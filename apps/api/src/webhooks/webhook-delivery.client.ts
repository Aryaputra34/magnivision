import { Inject, Injectable } from '@nestjs/common';
import { ENV, type Env } from '../config/env';
import type { WebhookDeliveryStatus } from './dto/webhook.dto';
import type { WebhookEventPayload } from './webhook-payload';
import { signWebhookPayload } from './webhook-signer';
import {
  assertSafeResolvedUrl,
  type WebhookUrlPolicy,
} from './webhook-url.validator';

const MAX_ERROR_LEN = 500;

export type DeliveryAttemptParams = {
  url: string;
  secret: string;
  timeoutMs: number;
  deliveryId: string;
  payload: WebhookEventPayload;
};

export type DeliveryAttemptResult = {
  status: WebhookDeliveryStatus;
  httpStatus: number | null;
  latencyMs: number;
  error: string | null;
};

function truncateError(msg: string): string {
  return msg.length > MAX_ERROR_LEN
    ? `${msg.slice(0, MAX_ERROR_LEN - 3)}...`
    : msg;
}

function describeFetchError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = (err as Error & { cause?: unknown }).cause;
  if (
    cause instanceof Error &&
    cause.message &&
    cause.message !== err.message
  ) {
    return `${err.message}: ${cause.message}`;
  }
  return err.message || err.name;
}

/**
 * Executes a single signed HTTP POST webhook delivery with SSRF/DNS-rebinding protection,
 * redirect blocking, HMAC-SHA256 signing, and per-endpoint timeout.
 */
@Injectable()
export class WebhookDeliveryClient {
  constructor(@Inject(ENV) private readonly env: Env) {}

  get urlPolicy(): WebhookUrlPolicy {
    return {
      allowPrivateLan: this.env.WEBHOOK_ALLOW_PRIVATE_LAN,
      allowLoopback: this.env.WEBHOOK_ALLOW_LOOPBACK,
    };
  }

  async deliverOnce(
    params: DeliveryAttemptParams,
  ): Promise<DeliveryAttemptResult> {
    const startedAt = Date.now();

    try {
      await assertSafeResolvedUrl(params.url, this.urlPolicy);
    } catch (err) {
      return {
        status: 'FAILED',
        httpStatus: null,
        latencyMs: Date.now() - startedAt,
        error: truncateError(describeFetchError(err)),
      };
    }

    const rawBody = JSON.stringify(params.payload);
    const timestampMs = Date.now();
    const signature = signWebhookPayload(params.secret, timestampMs, rawBody);

    try {
      const response = await fetch(params.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Webhook-Id': params.deliveryId,
          'X-Event-Id': params.payload.id,
          'X-Webhook-Timestamp': String(timestampMs),
          'X-Signature-256': signature,
        },
        body: rawBody,
        redirect: 'error',
        signal: AbortSignal.timeout(params.timeoutMs),
      });

      // Drain/cancel body promptly so sockets are returned to the pool.
      await response.body?.cancel().catch(() => undefined);

      const latencyMs = Date.now() - startedAt;
      if (response.ok) {
        return {
          status: 'DELIVERED',
          httpStatus: response.status,
          latencyMs,
          error: null,
        };
      }

      const statusLine = `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`;
      return {
        status: 'FAILED',
        httpStatus: response.status,
        latencyMs,
        error: truncateError(statusLine),
      };
    } catch (err) {
      return {
        status: 'FAILED',
        httpStatus: null,
        latencyMs: Date.now() - startedAt,
        error: truncateError(describeFetchError(err)),
      };
    }
  }
}
