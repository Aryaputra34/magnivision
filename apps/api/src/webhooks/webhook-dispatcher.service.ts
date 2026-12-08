import { randomUUID } from 'node:crypto';
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import type { EventMessage } from '@magnivision/contracts';
import type { Subscription } from 'rxjs';
import { IngestService, type IngestCommit } from '../ingest/ingest.service';
import { LicenseService } from '../license/license.service';
import { PrismaService } from '../prisma/prisma.service';
import { RedisPubSub } from '../redis/pubsub';
import {
  matchesWebhookEndpoint,
  type WebhookFilterTarget,
} from './webhook-matcher';
import { buildWebhookPayload } from './webhook-payload';
import {
  WebhookQueueService,
  type WebhookJobData,
} from './webhook-queue.service';

export const WEBHOOKS_CHANGED_CHANNEL = 'webhooks:changed';
const CACHE_TTL_MS = 30_000;

type CachedEndpoint = WebhookFilterTarget & { id: string };

/**
 * Listens to `IngestService.committed$` and enqueues matching events to BullMQ `webhooks`.
 * Runs fire-and-forget after commit & XACK; any error here is logged and swallowed so ingest
 * is never delayed or disrupted by webhook failures.
 */
@Injectable()
export class WebhookDispatcherService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WebhookDispatcherService.name);
  private ingestSub?: Subscription;
  private pubsubUnsub?: () => Promise<void>;
  private cached: { expiresAt: number; endpoints: CachedEndpoint[] } | null =
    null;

  constructor(
    private readonly ingest: IngestService,
    private readonly prisma: PrismaService,
    private readonly queue: WebhookQueueService,
    private readonly pubsub: RedisPubSub,
    private readonly license: LicenseService,
  ) {}

  onModuleInit(): void {
    this.ingestSub = this.ingest.committed$.subscribe((commit) => {
      if (commit.events.length === 0) return;
      void this.handleCommit(commit).catch((err: unknown) => {
        this.logger.warn(
          `webhook dispatch failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    });

    void this.pubsub
      .subscribe(WEBHOOKS_CHANGED_CHANNEL, () => {
        this.invalidateCache();
      })
      .then((unsub) => {
        this.pubsubUnsub = unsub;
      })
      .catch((err: unknown) => {
        this.logger.warn(
          `failed to subscribe to ${WEBHOOKS_CHANGED_CHANNEL}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
  }

  async onModuleDestroy(): Promise<void> {
    this.ingestSub?.unsubscribe();
    this.ingestSub = undefined;
    if (this.pubsubUnsub) {
      const unsub = this.pubsubUnsub;
      this.pubsubUnsub = undefined;
      await unsub().catch(() => undefined);
    }
  }

  invalidateCache(): void {
    this.cached = null;
  }

  async handleCommit(commit: IngestCommit): Promise<void> {
    await this.dispatchEvents(commit.events);
  }

  async dispatchEvents(events: EventMessage[]): Promise<number> {
    if (events.length === 0) return 0;
    if (!this.license.hasFeature('webhooks')) return 0;
    const endpoints = await this.activeEndpoints();
    if (endpoints.length === 0) return 0;

    const jobs: WebhookJobData[] = [];
    for (const event of events) {
      let payload: ReturnType<typeof buildWebhookPayload> | null = null;
      for (const endpoint of endpoints) {
        if (!matchesWebhookEndpoint(endpoint, event)) continue;
        payload ??= buildWebhookPayload(event);
        jobs.push({
          deliveryId: randomUUID(),
          endpointId: endpoint.id,
          payload,
        });
      }
    }

    if (jobs.length === 0) return 0;
    await this.queue.enqueueBatch(jobs);
    return jobs.length;
  }

  private async activeEndpoints(): Promise<CachedEndpoint[]> {
    const now = Date.now();
    if (this.cached && now < this.cached.expiresAt) {
      return this.cached.endpoints;
    }
    const endpoints = await this.prisma.webhookEndpoint.findMany({
      where: { enabled: true },
      select: {
        id: true,
        enabled: true,
        cameraIds: true,
        useCases: true,
        eventTypes: true,
        minSeverity: true,
      },
    });
    this.cached = { expiresAt: now + CACHE_TTL_MS, endpoints };
    return endpoints;
  }
}
