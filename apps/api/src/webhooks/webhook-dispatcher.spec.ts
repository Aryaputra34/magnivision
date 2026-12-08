import type { EventMessage } from '@magnivision/contracts';
import { Subject } from 'rxjs';
import type { IngestCommit, IngestService } from '../ingest/ingest.service';
import type { LicenseService } from '../license/license.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { RedisPubSub } from '../redis/pubsub';
import { WebhookDispatcherService } from './webhook-dispatcher.service';
import type { WebhookQueueService } from './webhook-queue.service';

const makeEvent = (overrides: Partial<EventMessage> = {}): EventMessage => ({
  message: 'event',
  id: 'evt_01',
  time: '2026-12-02T09:15:00.123Z',
  cameraId: 'cam_gate_01',
  useCase: 'vehicle_gate',
  type: 'vehicle_crossing',
  severity: 'warning',
  configVersion: 1,
  schemaVersion: 1,
  snapshotPath: 'cam_gate_01/2026-12-02/evt_01.jpg',
  data: { direction: 'ENTRY' },
  ...overrides,
});

describe('WebhookDispatcherService', () => {
  it('enqueues matched events and swallows queue errors from committed$ without affecting ingest', async () => {
    const committed$ = new Subject<IngestCommit>();
    const enqueueBatch = jest
      .fn()
      .mockRejectedValueOnce(new Error('redis down'))
      .mockResolvedValue(undefined);
    const findMany = jest.fn().mockResolvedValue([
      {
        id: 'wh-1',
        enabled: true,
        cameraIds: ['cam_gate_01'],
        useCases: [],
        eventTypes: [],
        minSeverity: 'info',
      },
      {
        id: 'wh-2',
        enabled: true,
        cameraIds: ['cam_other'],
        useCases: [],
        eventTypes: [],
        minSeverity: 'info',
      },
    ]);
    const pubsub = {
      subscribe: jest.fn().mockResolvedValue(() => Promise.resolve()),
    } as unknown as RedisPubSub;

    const license = {
      hasFeature: jest.fn().mockReturnValue(true),
    } as unknown as LicenseService;

    const dispatcher = new WebhookDispatcherService(
      { committed$ } as unknown as IngestService,
      { webhookEndpoint: { findMany } } as unknown as PrismaService,
      { enqueueBatch } as unknown as WebhookQueueService,
      pubsub,
      license,
    );

    dispatcher.onModuleInit();

    // First commit triggers a rejected queue call: must NOT throw synchronously or crash the subject.
    expect(() =>
      committed$.next({
        events: [makeEvent()],
        cameraIds: ['cam_gate_01'],
        useCases: ['vehicle_gate'],
        shapes: ['event'],
      }),
    ).not.toThrow();

    await new Promise((r) => setTimeout(r, 20));
    expect(enqueueBatch).toHaveBeenCalledTimes(1);
    const [firstBatch] = enqueueBatch.mock.calls[0] as [
      Array<{
        endpointId: string;
        payload: {
          payloadVersion: number;
          id: string;
          snapshotUrl: string | null;
        };
      }>,
    ];
    expect(firstBatch).toHaveLength(1);
    expect(firstBatch[0].endpointId).toBe('wh-1');
    expect(firstBatch[0].payload.payloadVersion).toBe(1);
    expect(firstBatch[0].payload.id).toBe('evt_01');
    expect(firstBatch[0].payload.snapshotUrl).toBe(
      '/media/snapshots/cam_gate_01/2026-12-02/evt_01.jpg',
    );

    // Second commit reuses the in-memory cache (findMany still called once)
    await dispatcher.dispatchEvents([makeEvent({ id: 'evt_02' })]);
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(enqueueBatch).toHaveBeenCalledTimes(2);

    // Invalidating cache forces reload on next dispatch
    dispatcher.invalidateCache();
    await dispatcher.dispatchEvents([makeEvent({ id: 'evt_03' })]);
    expect(findMany).toHaveBeenCalledTimes(2);

    await dispatcher.onModuleDestroy();
  });
});
