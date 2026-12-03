import { DEFAULT_WEBHOOK_BACKOFF_MS } from './webhook-queue.service';
import { WebhookWorkerService } from './webhook-worker.service';

describe('WebhookWorkerService.backoffDelay', () => {
  it('follows the Spec 5.2 backoff schedule (2s, 10s, 30s, 2m, 10m)', () => {
    const worker = new WebhookWorkerService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      DEFAULT_WEBHOOK_BACKOFF_MS,
    );

    expect(worker.backoffDelay(1)).toBe(2_000);
    expect(worker.backoffDelay(2)).toBe(10_000);
    expect(worker.backoffDelay(3)).toBe(30_000);
    expect(worker.backoffDelay(4)).toBe(120_000);
    expect(worker.backoffDelay(5)).toBe(600_000);
    expect(worker.backoffDelay(6)).toBe(600_000);
  });
});
