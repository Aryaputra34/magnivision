import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { type ConnectionOptions, Queue } from 'bullmq';
import { ENV, type Env } from '../config/env';
import type { WebhookEventPayload } from './webhook-payload';

export const WEBHOOK_QUEUE_NAME = 'webhooks';
export const WEBHOOK_BACKOFF_TYPE = 'webhook';
/** Initial attempt (1) + 5 retries = 6 total attempts per Spec 5.2. */
export const WEBHOOK_MAX_ATTEMPTS = 6;
/** Exact retry backoff schedule per Spec 5.2: 2s, 10s, 30s, 2m, 10m. */
export const DEFAULT_WEBHOOK_BACKOFF_MS: readonly number[] = [
  2_000, 10_000, 30_000, 120_000, 600_000,
];
/** Optional DI override for faster deterministic retry testing. */
export const WEBHOOK_BACKOFF_MS = Symbol('WEBHOOK_BACKOFF_MS');

export type WebhookJobData = {
  deliveryId: string;
  endpointId: string;
  payload: WebhookEventPayload;
};

/**
 * Parses `REDIS_URL` into BullMQ `ConnectionOptions`.
 * Uses a dedicated connection separate from the shared `REDIS` client because BullMQ workers
 * require `maxRetriesPerRequest: null` and blocking commands without short `commandTimeout`.
 */
export function bullRedisConnection(
  redisUrl: string,
  overrides: Partial<ConnectionOptions> = {},
): ConnectionOptions {
  const parsed = new URL(redisUrl);
  const dbPath = parsed.pathname.replace(/^\//, '');
  const db = dbPath && /^\d+$/.test(dbPath) ? Number(dbPath) : 0;
  return {
    host: parsed.hostname || '127.0.0.1',
    port: parsed.port ? Number(parsed.port) : 6379,
    ...(parsed.username
      ? { username: decodeURIComponent(parsed.username) }
      : {}),
    ...(parsed.password
      ? { password: decodeURIComponent(parsed.password) }
      : {}),
    db,
    ...(parsed.protocol === 'rediss:' ? { tls: {} } : {}),
    maxRetriesPerRequest: null,
    ...overrides,
  };
}

/**
 * Producer wrapper around BullMQ queue `webhooks`.
 * Created only in `onModuleInit` so `npm run openapi` / `swagger.spec.ts` (which never call
 * `app.init()`) never open Redis sockets.
 */
@Injectable()
export class WebhookQueueService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WebhookQueueService.name);
  private queue: Queue<WebhookJobData> | null = null;

  constructor(@Inject(ENV) private readonly env: Env) {}

  onModuleInit(): void {
    this.queue = new Queue<WebhookJobData>(WEBHOOK_QUEUE_NAME, {
      connection: bullRedisConnection(this.env.REDIS_URL, {
        enableOfflineQueue: false,
        maxRetriesPerRequest: 1,
      }),
      defaultJobOptions: {
        attempts: WEBHOOK_MAX_ATTEMPTS,
        backoff: { type: WEBHOOK_BACKOFF_TYPE },
        removeOnComplete: { age: 3600, count: 1000 },
        removeOnFail: { age: 86400, count: 5000 },
      },
    });
    this.queue.on('error', (err: Error) => {
      this.logger.warn(`BullMQ webhook queue error: ${err.message}`);
    });
  }

  async onModuleDestroy(): Promise<void> {
    if (!this.queue) return;
    const queue = this.queue;
    this.queue = null;
    await queue.close().catch((err: unknown) => {
      this.logger.warn(
        `Failed to close webhook queue: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  async enqueueBatch(jobs: WebhookJobData[]): Promise<void> {
    if (jobs.length === 0 || !this.queue) return;
    await this.queue.addBulk(
      jobs.map((data) => ({
        name: 'deliver',
        data,
        opts: {
          jobId: data.deliveryId,
        },
      })),
    );
  }
}
