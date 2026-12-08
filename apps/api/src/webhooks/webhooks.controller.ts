import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import {
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Request } from 'express';
import { setAudit } from '../audit/audit-context';
import { MinRole } from '../auth/decorators';
import { LicenseService } from '../license/license.service';
import { INTEGRATION_TAG } from '../openapi/swagger';
import {
  CreatedWebhookEndpointDto,
  CreateWebhookDto,
  RotatedWebhookSecretDto,
  UpdateWebhookDto,
  WebhookDeliveryPageDto,
  WebhookDeliveryQueryDto,
  WebhookEndpointDto,
  WebhookTestResultDto,
} from './dto/webhook.dto';
import { webhookAuditView, WebhooksService } from './webhooks.service';

/**
 * Webhook endpoint management, test firing, and delivery history.
 * Requires MANAGER or SUPERADMIN so USER API tokens remain strictly read-only.
 */
@MinRole('MANAGER')
@ApiTags(INTEGRATION_TAG)
@Controller('webhooks')
export class WebhooksController {
  constructor(
    private readonly webhooks: WebhooksService,
    private readonly license: LicenseService,
  ) {}

  @Get()
  @ApiOkResponse({ type: [WebhookEndpointDto] })
  list(): Promise<WebhookEndpointDto[]> {
    return this.webhooks.list();
  }

  @Get(':id')
  @ApiOkResponse({ type: WebhookEndpointDto })
  get(
    @Param('id', new ParseUUIDPipe()) id: string,
  ): Promise<WebhookEndpointDto> {
    return this.webhooks.get(id);
  }

  /** Creates a webhook endpoint. Returns the signing `secret` once. */
  @Post()
  @ApiCreatedResponse({ type: CreatedWebhookEndpointDto })
  async create(
    @Body() dto: CreateWebhookDto,
    @Req() req: Request,
  ): Promise<CreatedWebhookEndpointDto> {
    this.license.assertFeature('webhooks');
    const { row, created } = await this.webhooks.create(dto);
    setAudit(req, {
      action: 'webhook.create',
      entity: 'webhook',
      entityId: row.id,
      after: webhookAuditView(row),
    });
    return created;
  }

  @Patch(':id')
  @ApiOkResponse({ type: WebhookEndpointDto })
  async update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateWebhookDto,
    @Req() req: Request,
  ): Promise<WebhookEndpointDto> {
    this.license.assertFeature('webhooks');
    const { before, after, secretChanged, view } = await this.webhooks.update(
      id,
      dto,
    );
    setAudit(req, {
      action: 'webhook.update',
      entity: 'webhook',
      entityId: id,
      before: webhookAuditView(before),
      after: {
        ...webhookAuditView(after),
        secretChanged,
      },
    });
    return view;
  }

  @Delete(':id')
  @HttpCode(204)
  @ApiNoContentResponse()
  async remove(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<void> {
    const before = await this.webhooks.remove(id);
    setAudit(req, {
      action: 'webhook.delete',
      entity: 'webhook',
      entityId: id,
      before: webhookAuditView(before),
    });
  }

  /** Rotates the HMAC-SHA256 signing secret. Returns the new `secret` once. */
  @Post(':id/rotate-secret')
  @HttpCode(200)
  @ApiOkResponse({ type: RotatedWebhookSecretDto })
  async rotateSecret(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<RotatedWebhookSecretDto> {
    this.license.assertFeature('webhooks');
    const { row, rotated } = await this.webhooks.rotateSecret(id);
    setAudit(req, {
      action: 'webhook.rotate_secret',
      entity: 'webhook',
      entityId: row.id,
      after: { id: row.id, name: row.name, secretRotated: true },
    });
    return rotated;
  }

  /** Fires one synchronous dummy `webhook.test` event and records a delivery log row. */
  @Post(':id/test')
  @HttpCode(200)
  @ApiOkResponse({ type: WebhookTestResultDto })
  async test(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: Request,
  ): Promise<WebhookTestResultDto> {
    this.license.assertFeature('webhooks');
    const result = await this.webhooks.test(id);
    setAudit(req, {
      action: 'webhook.test',
      entity: 'webhook',
      entityId: id,
      after: {
        delivered: result.delivered,
        httpStatus: result.httpStatus,
        latencyMs: result.latencyMs,
      },
    });
    return result;
  }

  /** Delivery log for an endpoint, newest first (7-day retention). */
  @Get(':id/deliveries')
  @ApiOkResponse({ type: WebhookDeliveryPageDto })
  deliveries(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query() query: WebhookDeliveryQueryDto,
  ): Promise<WebhookDeliveryPageDto> {
    return this.webhooks.listDeliveries(id, query);
  }
}
