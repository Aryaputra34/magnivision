import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { type Job, Worker } from 'bullmq';
import { UrlCipher } from '../cameras/url-cipher';
import { ENV, type Env } from '../config/env';
import { PrismaService } from '../prisma/prisma.service';
import { WebhookDeliveryClient } from './webhook-delivery.client';
import {
  bullRedisConnection,
  DEFAULT_WEBHOOK_BACKOFF_MS,
  WEBHOOK_BACKOFF_MS,
  WEBHOOK_QUEUE_NAME,
  type WebhookJobData,
} from './webhook-queue.service';

const WORKER_CONCURRENCY = 10;

/**
 * BullMQ worker for asynchronous webhook delivery.
 * Runs only when `JOBS=on` (matching OfflineJob/RetentionJob so second API replicas with
 * `JOBS=off` and unrelated e2e suites do not spawn extra workers).
 */
@Injectable()
export class WebhookWorkerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(WebhookWorkerService.name);
  private worker: Worker<WebhookJobData> | null = null;

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly prisma: PrismaService,
    private readonly cipher: UrlCipher,
    private readonly client: WebhookDeliveryClient,
    @Inject(WEBHOOK_BACKOFF_MS)
    private readonly backoffSchedule: readonly number[] = DEFAULT_WEBHOOK_BACKOFF_MS,
  ) {}

  onModuleInit(): void {
    if (this.env.JOBS !== 'on') return;

    this.worker = new Worker<WebhookJobData>(
      WEBHOOK_QUEUE_NAME,
      (job) => this.processJob(job),
      {
        connection: bullRedisConnection(this.env.REDIS_URL),
        concurrency: WORKER_CONCURRENCY,
        settings: {
          backoffStrategy: (attemptsMade: number) =>
            this.backoffDelay(attemptsMade),
        },
      },
    );
    this.worker.on('error', (err: Error) => {
      this.logger.warn(`BullMQ webhook worker error: ${err.message}`);
    });
  }

  async onModuleDestroy(): Promise<void> {
    if (!this.worker) return;
    const worker = this.worker;
    this.worker = null;
    await worker.close().catch((err: unknown) => {
      this.logger.warn(
        `Failed to close webhook worker: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  /** Exposed for unit testing and BullMQ custom backoff strategy. */
  backoffDelay(attemptsMade: number): number {
    const idx = Math.max(
      0,
      Math.min(attemptsMade - 1, this.backoffSchedule.length - 1),
    );
    return this.backoffSchedule[idx] ?? 2_000;
  }

  /**
   * Processes one delivery attempt: reloads the latest endpoint (skipping if deleted/disabled),
   * decrypts the secret, sends the signed POST, logs an append-only `WebhookDelivery` row, and
   * throws on failure so BullMQ schedules the next backoff retry.
   */
  async processJob(job: Job<WebhookJobData>): Promise<void> {
    const { deliveryId, endpointId, payload } = job.data;
    const endpoint = await this.prisma.webhookEndpoint.findUnique({
      where: { id: endpointId },
    });
    if (!endpoint || !endpoint.enabled) {
      return;
    }

    const secret = this.cipher.decrypt(endpoint.secretEnc);
    const attemptNumber = job.attemptsMade + 1;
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
        attempts: attemptNumber,
        latencyMs: result.latencyMs,
        error: result.error,
      },
    });

    if (result.status === 'FAILED') {
      throw new Error(result.error ?? 'Webhook delivery failed');
    }
  }
}
