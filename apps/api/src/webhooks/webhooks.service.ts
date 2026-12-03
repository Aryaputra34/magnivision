import { randomUUID } from 'node:crypto';
import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import type Redis from 'ioredis';
import { UrlCipher } from '../cameras/url-cipher';
import { apiError, type FieldError } from '../common/errors';
import { ENV, type Env } from '../config/env';
import { ContractsService } from '../contracts/contracts.service';
import type {
  WebhookDelivery,
  WebhookEndpoint,
} from '../generated/prisma/client';
import { Severity } from '../generated/prisma/enums';
import { PrismaService } from '../prisma/prisma.service';
import { REDIS } from '../redis/redis.constants';
import {
  DEFAULT_DELIVERIES_LIMIT,
  type CreatedWebhookEndpointDto,
  type CreateWebhookDto,
  type RotatedWebhookSecretDto,
  type UpdateWebhookDto,
  type WebhookDeliveryDto,
  type WebhookDeliveryPageDto,
  type WebhookDeliveryQueryDto,
  type WebhookDeliveryStatus,
  type WebhookEndpointDto,
  type WebhookTestResultDto,
} from './dto/webhook.dto';
import { WebhookDeliveryClient } from './webhook-delivery.client';
import {
  WebhookDispatcherService,
  WEBHOOKS_CHANGED_CHANNEL,
} from './webhook-dispatcher.service';
import { buildTestWebhookPayload } from './webhook-payload';
import { generateWebhookSecret } from './webhook-signer';
import { validateWebhookUrl } from './webhook-url.validator';

const POSITIVE_INT_CURSOR = /^\d+$/;

function uniqueTrimmed(values: string[] | undefined): string[] {
  if (!values) return [];
  return [...new Set(values.map((v) => v.trim()).filter((v) => v.length > 0))];
}

function toView(row: WebhookEndpoint): WebhookEndpointDto {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    enabled: row.enabled,
    cameraIds: row.cameraIds,
    useCases: row.useCases,
    eventTypes: row.eventTypes,
    minSeverity: row.minSeverity,
    timeoutMs: row.timeoutMs,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function toDeliveryDto(row: WebhookDelivery): WebhookDeliveryDto {
  return {
    id: String(row.id),
    endpointId: row.endpointId,
    eventId: row.eventId,
    status: row.status as WebhookDeliveryStatus,
    httpStatus: row.httpStatus,
    attempts: row.attempts,
    latencyMs: row.latencyMs,
    error: row.error,
    createdAt: row.createdAt,
  };
}

export function webhookAuditView(
  row: WebhookEndpoint,
): Record<string, unknown> {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    enabled: row.enabled,
    cameraIds: row.cameraIds,
    useCases: row.useCases,
    eventTypes: row.eventTypes,
    minSeverity: row.minSeverity,
    timeoutMs: row.timeoutMs,
  };
}

@Injectable()
export class WebhooksService {
  constructor(
    @Inject(ENV) private readonly env: Env,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly prisma: PrismaService,
    private readonly contracts: ContractsService,
    private readonly cipher: UrlCipher,
    private readonly client: WebhookDeliveryClient,
    private readonly dispatcher: WebhookDispatcherService,
  ) {}

  async list(): Promise<WebhookEndpointDto[]> {
    const rows = await this.prisma.webhookEndpoint.findMany({
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    });
    return rows.map(toView);
  }

  async get(id: string): Promise<WebhookEndpointDto> {
    return toView(await this.findOrThrow(id));
  }

  async create(dto: CreateWebhookDto): Promise<{
    row: WebhookEndpoint;
    created: CreatedWebhookEndpointDto;
  }> {
    const name = this.normalizeName(dto.name);
    const url = this.validateUrl(dto.url);
    const { useCases, eventTypes } = this.validateCatalogFilters(
      dto.useCases,
      dto.eventTypes,
    );
    const rawSecret = dto.secret ?? generateWebhookSecret();
    const secretEnc = this.cipher.encrypt(rawSecret);

    const row = await this.prisma.webhookEndpoint.create({
      data: {
        name,
        url,
        secretEnc,
        enabled: dto.enabled ?? true,
        cameraIds: uniqueTrimmed(dto.cameraIds),
        useCases,
        eventTypes,
        minSeverity: dto.minSeverity ?? Severity.info,
        timeoutMs: dto.timeoutMs ?? 5000,
      },
    });
    await this.notifyChanged();

    return {
      row,
      created: {
        ...toView(row),
        secret: rawSecret,
      },
    };
  }

  async update(
    id: string,
    dto: UpdateWebhookDto,
  ): Promise<{
    before: WebhookEndpoint;
    after: WebhookEndpoint;
    secretChanged: boolean;
    view: WebhookEndpointDto;
  }> {
    const before = await this.findOrThrow(id);
    const secretChanged = dto.secret !== undefined;
    const { useCases, eventTypes } = this.validateCatalogFilters(
      dto.useCases,
      dto.eventTypes,
    );

    const after = await this.prisma.webhookEndpoint.update({
      where: { id },
      data: {
        ...(dto.name !== undefined
          ? { name: this.normalizeName(dto.name) }
          : {}),
        ...(dto.url !== undefined ? { url: this.validateUrl(dto.url) } : {}),
        ...(dto.secret !== undefined
          ? { secretEnc: this.cipher.encrypt(dto.secret) }
          : {}),
        ...(dto.enabled !== undefined ? { enabled: dto.enabled } : {}),
        ...(dto.cameraIds !== undefined
          ? { cameraIds: uniqueTrimmed(dto.cameraIds) }
          : {}),
        ...(dto.useCases !== undefined ? { useCases } : {}),
        ...(dto.eventTypes !== undefined ? { eventTypes } : {}),
        ...(dto.minSeverity !== undefined
          ? { minSeverity: dto.minSeverity }
          : {}),
        ...(dto.timeoutMs !== undefined ? { timeoutMs: dto.timeoutMs } : {}),
      },
    });
    await this.notifyChanged();

    return { before, after, secretChanged, view: toView(after) };
  }

  async remove(id: string): Promise<WebhookEndpoint> {
    const before = await this.findOrThrow(id);
    await this.prisma.webhookEndpoint.delete({ where: { id } });
    await this.notifyChanged();
    return before;
  }

  async rotateSecret(id: string): Promise<{
    row: WebhookEndpoint;
    rotated: RotatedWebhookSecretDto;
  }> {
    await this.findOrThrow(id);
    const rawSecret = generateWebhookSecret();
    const row = await this.prisma.webhookEndpoint.update({
      where: { id },
      data: { secretEnc: this.cipher.encrypt(rawSecret) },
    });
    await this.notifyChanged();
    return {
      row,
      rotated: {
        id: row.id,
        secret: rawSecret,
        updatedAt: row.updatedAt,
      },
    };
  }

  /**
   * Sends a single synchronous dummy `webhook.test` event without BullMQ retries so the UI
   * gets immediate delivery status, latency, and error details.
   */
  async test(id: string): Promise<WebhookTestResultDto> {
    const endpoint = await this.findOrThrow(id);
    const secret = this.cipher.decrypt(endpoint.secretEnc);
    const deliveryId = randomUUID();
    const payload = buildTestWebhookPayload();

    const result = await this.client.deliverOnce({
      url: endpoint.url,
      secret,
      timeoutMs: endpoint.timeoutMs,
      deliveryId,
      payload,
    });

    await this.prisma.webhookDelivery.create({
      data: {
        endpointId: endpoint.id,
        eventId: payload.id,
        status: result.status,
        httpStatus: result.httpStatus,
        attempts: 1,
        latencyMs: result.latencyMs,
        error: result.error,
      },
    });

    return {
      delivered: result.status === 'DELIVERED',
      deliveryId,
      httpStatus: result.httpStatus,
      latencyMs: result.latencyMs,
      error: result.error,
    };
  }

  async listDeliveries(
    endpointId: string,
    query: WebhookDeliveryQueryDto,
  ): Promise<WebhookDeliveryPageDto> {
    await this.findOrThrow(endpointId);

    let cursorId: bigint | null = null;
    if (query.cursor !== undefined) {
      if (!POSITIVE_INT_CURSOR.test(query.cursor)) {
        throw apiError(400, 'VALIDATION_FAILED', 'Request validation failed', [
          {
            path: '/cursor',
            message: 'is not a delivery cursor this API issued',
          },
        ]);
      }
      cursorId = BigInt(query.cursor);
    }

    const limit = query.limit ?? DEFAULT_DELIVERIES_LIMIT;
    const found = await this.prisma.webhookDelivery.findMany({
      where: {
        endpointId,
        ...(query.status ? { status: query.status } : {}),
        ...(cursorId !== null ? { id: { lt: cursorId } } : {}),
      },
      orderBy: { id: 'desc' },
      take: limit + 1,
    });

    const hasMore = found.length > limit;
    const page = hasMore ? found.slice(0, limit) : found;
    return {
      rows: page.map(toDeliveryDto),
      nextCursor: hasMore ? String(page[page.length - 1].id) : null,
    };
  }

  private async findOrThrow(id: string): Promise<WebhookEndpoint> {
    const row = await this.prisma.webhookEndpoint.findUnique({ where: { id } });
    if (!row) throw new NotFoundException('Webhook endpoint not found');
    return row;
  }

  private normalizeName(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) {
      throw apiError(400, 'VALIDATION_FAILED', 'Request validation failed', [
        { path: '/name', message: 'name must not be empty' },
      ]);
    }
    return trimmed;
  }

  private validateUrl(raw: string): string {
    const trimmed = raw.trim();
    const result = validateWebhookUrl(trimmed, {
      allowPrivateLan: this.env.WEBHOOK_ALLOW_PRIVATE_LAN,
      allowLoopback: this.env.WEBHOOK_ALLOW_LOOPBACK,
    });
    if (!result.ok) {
      throw apiError(400, 'VALIDATION_FAILED', 'Request validation failed', [
        { path: '/url', message: result.reason },
      ]);
    }
    return trimmed;
  }

  /**
   * Validates `useCases` and qualified `<useCase>.<type>` `eventTypes` against the loaded
   * contracts registry (the same catalog exposed by `GET /api/v1/usecases`).
   */
  private validateCatalogFilters(
    rawUseCases: string[] | undefined,
    rawEventTypes: string[] | undefined,
  ): { useCases: string[]; eventTypes: string[] } {
    const errors: FieldError[] = [];
    const catalog = this.contracts.registry.useCases;

    const useCases: string[] = [];
    const seenUseCases = new Set<string>();
    if (rawUseCases) {
      for (let i = 0; i < rawUseCases.length; i++) {
        const uc = rawUseCases[i].trim();
        if (!uc || !catalog.has(uc)) {
          errors.push({
            path: `/useCases/${i}`,
            message: `Unknown use case "${uc}"`,
          });
          continue;
        }
        if (!seenUseCases.has(uc)) {
          seenUseCases.add(uc);
          useCases.push(uc);
        }
      }
    }

    const eventTypes: string[] = [];
    const seenEventTypes = new Set<string>();
    if (rawEventTypes) {
      for (let i = 0; i < rawEventTypes.length; i++) {
        const et = rawEventTypes[i].trim();
        const parts = et.split('.');
        if (parts.length !== 2 || !parts[0] || !parts[1]) {
          errors.push({
            path: `/eventTypes/${i}`,
            message: `Event type "${et}" must be qualified as "<useCase>.<type>"`,
          });
          continue;
        }
        const [uc, type] = parts;
        const contract = catalog.get(uc);
        if (!contract) {
          errors.push({
            path: `/eventTypes/${i}`,
            message: `Unknown use case "${uc}" in "${et}"`,
          });
          continue;
        }
        if (!Object.prototype.hasOwnProperty.call(contract.events, type)) {
          errors.push({
            path: `/eventTypes/${i}`,
            message: `Unknown event type "${type}" for use case "${uc}"`,
          });
          continue;
        }
        if (!seenEventTypes.has(et)) {
          seenEventTypes.add(et);
          eventTypes.push(et);
        }
      }
    }

    if (errors.length > 0) {
      throw apiError(
        400,
        'VALIDATION_FAILED',
        'Request validation failed',
        errors,
      );
    }

    return { useCases, eventTypes };
  }

  private async notifyChanged(): Promise<void> {
    this.dispatcher.invalidateCache();
    await this.redis
      .publish(WEBHOOKS_CHANGED_CHANNEL, '1')
      .catch(() => undefined);
  }
}
