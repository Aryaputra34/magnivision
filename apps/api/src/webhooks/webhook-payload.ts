import { randomUUID } from 'node:crypto';
import type { EventMessage } from '@magnivision/contracts';
import type { Severity } from '../generated/prisma/enums';

export const WEBHOOK_PAYLOAD_VERSION = 1;

export type WebhookEventPayload = {
  payloadVersion: number;
  id: string;
  time: string;
  cameraId: string | null;
  useCase: string;
  type: string;
  severity: Severity;
  data: Record<string, unknown>;
  snapshotUrl: string | null;
};

/** Same snapshot URL encoding as REST `eventRow()` in `reports/rows.ts`. */
export function snapshotUrlOf(snapshotPath: string | null): string | null {
  if (!snapshotPath) return null;
  return `/media/snapshots/${snapshotPath
    .split('/')
    .map(encodeURIComponent)
    .join('/')}`;
}

export function buildWebhookPayload(event: EventMessage): WebhookEventPayload {
  return {
    payloadVersion: WEBHOOK_PAYLOAD_VERSION,
    id: event.id,
    time: new Date(event.time).toISOString(),
    cameraId: event.cameraId,
    useCase: event.useCase,
    type: event.type,
    severity: event.severity,
    data: event.data,
    snapshotUrl: snapshotUrlOf(event.snapshotPath),
  };
}

export function buildTestWebhookPayload(): WebhookEventPayload {
  return {
    payloadVersion: WEBHOOK_PAYLOAD_VERSION,
    id: `evt_test_${randomUUID()}`,
    time: new Date().toISOString(),
    cameraId: null,
    useCase: 'system',
    type: 'webhook.test',
    severity: 'info',
    data: { message: 'MagniVision webhook test event' },
    snapshotUrl: null,
  };
}
