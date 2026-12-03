import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { RetentionJob } from '../src/jobs/retention.job';
import { PrismaService } from '../src/prisma/prisma.service';
import { WEBHOOK_BACKOFF_MS } from '../src/webhooks/webhook-queue.service';
import { signWebhookPayload } from '../src/webhooks/webhook-signer';
import { createTestApp } from './app';
import { asRole } from './helpers/auth';
import { eventMsg, xadd } from './helpers/messages';
import { flushRedis, ownerQuery, resetDb } from './setup/db';

type ReceivedRequest = {
  headers: IncomingMessage['headers'];
  rawBody: string;
  body: Record<string, unknown>;
};

async function startReceiver(
  handler: (req: ReceivedRequest) => number,
): Promise<{
  url: string;
  received: ReceivedRequest[];
  close: () => Promise<void>;
}> {
  const received: ReceivedRequest[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        // leave empty
      }
      const record: ReceivedRequest = {
        headers: req.headers,
        rawBody,
        body,
      };
      received.push(record);
      const status = handler(record);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: status >= 200 && status < 300 }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/webhook`,
    received,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

async function waitFor<T>(
  check: () => Promise<T | null | undefined | false>,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`waitFor timed out after ${timeoutMs} ms`);
}

describe('Webhooks (e2e)', () => {
  const apps: INestApplication<App>[] = [];

  const startApp = async (
    env: Record<string, string> = {},
    fastBackoff = false,
  ) => {
    const app = await createTestApp(
      env,
      fastBackoff
        ? (builder) =>
            builder
              .overrideProvider(WEBHOOK_BACKOFF_MS)
              .useValue([50, 50, 50, 50, 50])
        : undefined,
    );
    apps.push(app);
    return app;
  };

  beforeEach(async () => {
    await resetDb();
    await flushRedis();
  });

  afterEach(async () => {
    for (const app of apps.splice(0)) {
      await app.close();
    }
  });

  it('enforces RBAC, SSRF validation, secret confidentiality, rotation, and AuditLog redaction', async () => {
    const app = await startApp();
    const user = await asRole(app, 'USER');
    const manager = await asRole(app, 'MANAGER');

    // USER is rejected from managing webhooks
    await request(app.getHttpServer())
      .get('/api/v1/webhooks')
      .set('Cookie', user.cookie)
      .expect(403);
    await request(app.getHttpServer())
      .post('/api/v1/webhooks')
      .set('Cookie', user.cookie)
      .send({ name: 'Blocked', url: 'https://hooks.example.com/v1' })
      .expect(403);

    // SSRF rejections under strict defaults
    for (const badUrl of [
      'ftp://hooks.example.com/v1',
      'http://169.254.169.254/latest/meta-data/',
      'http://127.0.0.1:8080/hook',
      'http://192.168.1.50:8080/hook',
    ]) {
      const bad = await request(app.getHttpServer())
        .post('/api/v1/webhooks')
        .set('Cookie', manager.cookie)
        .send({ name: 'Bad URL', url: badUrl })
        .expect(400);
      const errBody = bad.body as {
        code: string;
        errors: { path: string }[];
      };
      expect(errBody.code).toBe('VALIDATION_FAILED');
      expect(errBody.errors.some((e) => e.path === '/url')).toBe(true);
    }

    // Catalog validation rejects unknown useCases and unqualified or unknown eventTypes
    const badCatalog = await request(app.getHttpServer())
      .post('/api/v1/webhooks')
      .set('Cookie', manager.cookie)
      .send({
        name: 'Bad Catalog',
        url: 'https://hooks.example.com/magnivision',
        useCases: ['vehicle_gat'],
        eventTypes: [
          'vehicle_crossing',
          'vehicle_gate.nonexistent',
          'unknown_uc.vehicle_crossing',
        ],
      })
      .expect(400);
    const catalogErr = badCatalog.body as {
      code: string;
      errors: { path: string }[];
    };
    expect(catalogErr.code).toBe('VALIDATION_FAILED');
    expect(catalogErr.errors.map((e) => e.path)).toEqual(
      expect.arrayContaining([
        '/useCases/0',
        '/eventTypes/0',
        '/eventTypes/1',
        '/eventTypes/2',
      ]),
    );

    // Create returns secret once
    const created = await request(app.getHttpServer())
      .post('/api/v1/webhooks')
      .set('Cookie', manager.cookie)
      .send({
        name: 'ERP Gate Hook',
        url: 'https://hooks.example.com/magnivision',
        cameraIds: ['cam1', 'cam1'],
        useCases: ['vehicle_gate'],
        eventTypes: ['vehicle_gate.vehicle_crossing'],
        minSeverity: 'warning',
        timeoutMs: 4000,
      })
      .expect(201);
    const body = created.body as {
      id: string;
      secret: string;
      cameraIds: string[];
      eventTypes: string[];
      timeoutMs: number;
    };
    expect(body.secret).toMatch(/^whsec_/);
    expect(body.cameraIds).toEqual(['cam1']);
    expect(body.eventTypes).toEqual(['vehicle_gate.vehicle_crossing']);
    expect(body.timeoutMs).toBe(4000);

    // PATCH also validates catalog filters
    await request(app.getHttpServer())
      .patch(`/api/v1/webhooks/${body.id}`)
      .set('Cookie', manager.cookie)
      .send({ eventTypes: ['vehicle_crossing'] })
      .expect(400);

    // GET never returns secret or secretEnc
    const got = await request(app.getHttpServer())
      .get(`/api/v1/webhooks/${body.id}`)
      .set('Cookie', manager.cookie)
      .expect(200);
    expect(got.body).not.toHaveProperty('secret');
    expect(got.body).not.toHaveProperty('secretEnc');

    const listed = await request(app.getHttpServer())
      .get('/api/v1/webhooks')
      .set('Cookie', manager.cookie)
      .expect(200);
    expect(listed.body).toHaveLength(1);
    expect((listed.body as Record<string, unknown>[])[0]).not.toHaveProperty(
      'secret',
    );

    // Update & rotate-secret
    await request(app.getHttpServer())
      .patch(`/api/v1/webhooks/${body.id}`)
      .set('Cookie', manager.cookie)
      .send({ name: 'ERP Gate Hook v2', enabled: false })
      .expect(200);

    const rotated = await request(app.getHttpServer())
      .post(`/api/v1/webhooks/${body.id}/rotate-secret`)
      .set('Cookie', manager.cookie)
      .expect(200);
    const newSecret = (rotated.body as { secret: string }).secret;
    expect(newSecret).toMatch(/^whsec_/);
    expect(newSecret).not.toBe(body.secret);

    // AuditLog never leaks raw or encrypted secrets
    const auditRows = await app.get(PrismaService).auditLog.findMany({
      where: { entity: 'webhook' },
    });
    expect(auditRows.length).toBeGreaterThanOrEqual(3);
    const serializedAudit = JSON.stringify(
      auditRows.map((r) => ({ before: r.before, after: r.after })),
    );
    expect(serializedAudit).not.toContain(body.secret);
    expect(serializedAudit).not.toContain(newSecret);

    // Delete
    await request(app.getHttpServer())
      .delete(`/api/v1/webhooks/${body.id}`)
      .set('Cookie', manager.cookie)
      .expect(204);
    await request(app.getHttpServer())
      .get(`/api/v1/webhooks/${body.id}`)
      .set('Cookie', manager.cookie)
      .expect(404);
  });

  it('delivers signed test events via POST /api/v1/webhooks/:id/test and records WebhookDelivery', async () => {
    const receiver = await startReceiver(() => 200);
    try {
      const app = await startApp({ WEBHOOK_ALLOW_LOOPBACK: 'true' });
      const manager = await asRole(app, 'MANAGER');

      const created = await request(app.getHttpServer())
        .post('/api/v1/webhooks')
        .set('Cookie', manager.cookie)
        .send({ name: 'Test Target', url: receiver.url })
        .expect(201);
      const { id, secret } = created.body as { id: string; secret: string };

      const tested = await request(app.getHttpServer())
        .post(`/api/v1/webhooks/${id}/test`)
        .set('Cookie', manager.cookie)
        .expect(200);
      expect(tested.body).toMatchObject({
        delivered: true,
        httpStatus: 200,
        error: null,
      });

      expect(receiver.received).toHaveLength(1);
      const req0 = receiver.received[0];
      const ts = Number(req0.headers['x-webhook-timestamp']);
      const expectedSig = signWebhookPayload(secret, ts, req0.rawBody);
      expect(req0.headers['x-signature-256']).toBe(expectedSig);
      expect(req0.headers['x-webhook-id']).toBe(
        (tested.body as { deliveryId: string }).deliveryId,
      );
      expect(req0.headers['x-event-id']).toBe(req0.body.id);
      expect(req0.body).toMatchObject({
        payloadVersion: 1,
        useCase: 'system',
        type: 'webhook.test',
        severity: 'info',
      });

      const deliveries = await request(app.getHttpServer())
        .get(`/api/v1/webhooks/${id}/deliveries`)
        .set('Cookie', manager.cookie)
        .expect(200);
      expect(
        (deliveries.body as { rows: Record<string, unknown>[] }).rows,
      ).toHaveLength(1);
      expect(
        (deliveries.body as { rows: Record<string, unknown>[] }).rows[0],
      ).toMatchObject({
        status: 'DELIVERED',
        httpStatus: 200,
        attempts: 1,
      });
    } finally {
      await receiver.close();
    }
  });

  it('resilience (Spec 7 #5): target fails -> ingest succeeds immediately -> BullMQ retries -> target recovers with valid HMAC', async () => {
    let returnStatus = 503;
    const receiver = await startReceiver(() => returnStatus);
    try {
      const app = await startApp(
        {
          INGEST: 'on',
          JOBS: 'on',
          WEBHOOK_ALLOW_LOOPBACK: 'true',
        },
        true,
      );
      const manager = await asRole(app, 'MANAGER');
      const prisma = app.get(PrismaService);

      // Seed a camera for the ingested event
      await ownerQuery(
        `INSERT INTO "Camera" ("id", "name", "sourceType", "mainStreamUrlEnc", "updatedAt")
         VALUES ('cam_gate_01', 'Gate 1', 'FILE', 'enc', now())`,
      );

      // Create two webhooks: one matching (with qualified eventType), one non-matching
      const matchingRes = await request(app.getHttpServer())
        .post('/api/v1/webhooks')
        .set('Cookie', manager.cookie)
        .send({
          name: 'Matching Hook',
          url: receiver.url,
          cameraIds: ['cam_gate_01'],
          useCases: ['cashier_presence'],
          eventTypes: ['cashier_presence.cashier_unattended'],
          minSeverity: 'info',
        })
        .expect(201);
      const matching = matchingRes.body as { id: string; secret: string };

      await request(app.getHttpServer())
        .post('/api/v1/webhooks')
        .set('Cookie', manager.cookie)
        .send({
          name: 'Non-Matching Hook',
          url: receiver.url,
          minSeverity: 'critical',
        })
        .expect(201);

      const eventPayload = eventMsg({
        cameraId: 'cam_gate_01',
        useCase: 'cashier_presence',
        type: 'cashier_unattended',
        severity: 'warning',
        snapshotPath: 'cam_gate_01/2026-12-02/evt_snap.jpg',
        data: { absentSec: 12 },
      });
      const eventId = eventPayload.id as string;

      // Ingest succeeds immediately even while receiver returns 503
      await xadd(eventPayload);
      const storedEvent = await waitFor(async () => {
        const found = await prisma.event.findUnique({
          where: { id: eventId },
        });
        return found ?? null;
      });
      expect(storedEvent).not.toBeNull();

      // Wait for at least 1 failed attempt logged in WebhookDelivery
      await waitFor(async () => {
        const failed = await prisma.webhookDelivery.findFirst({
          where: { endpointId: matching.id, status: 'FAILED' },
        });
        return failed ?? null;
      });

      // Bring target back online; BullMQ retry should succeed
      returnStatus = 200;

      const delivered = await waitFor(async () => {
        const ok = await prisma.webhookDelivery.findFirst({
          where: { endpointId: matching.id, status: 'DELIVERED' },
        });
        return ok ?? null;
      });
      expect(delivered.httpStatus).toBe(200);
      expect(delivered.attempts).toBeGreaterThanOrEqual(2);

      // Verify signature & body on the successful delivery
      const lastReq = receiver.received[receiver.received.length - 1];
      const ts = Number(lastReq.headers['x-webhook-timestamp']);
      expect(lastReq.headers['x-signature-256']).toBe(
        signWebhookPayload(matching.secret, ts, lastReq.rawBody),
      );
      expect(lastReq.headers['x-event-id']).toBe(eventId);
      expect(lastReq.body).toEqual({
        payloadVersion: 1,
        id: eventId,
        time: eventPayload.time,
        cameraId: 'cam_gate_01',
        useCase: 'cashier_presence',
        type: 'cashier_unattended',
        severity: 'warning',
        data: { absentSec: 12 },
        snapshotUrl: '/media/snapshots/cam_gate_01/2026-12-02/evt_snap.jpg',
      });

      // Verify delivery log pagination & status filter
      const page1 = await request(app.getHttpServer())
        .get(`/api/v1/webhooks/${matching.id}/deliveries?limit=1`)
        .set('Cookie', manager.cookie)
        .expect(200);
      const p1 = page1.body as {
        rows: { id: string; status: string }[];
        nextCursor: string | null;
      };
      expect(p1.rows).toHaveLength(1);
      expect(p1.rows[0].status).toBe('DELIVERED');
      expect(p1.nextCursor).not.toBeNull();

      const page2 = await request(app.getHttpServer())
        .get(
          `/api/v1/webhooks/${matching.id}/deliveries?limit=1&cursor=${p1.nextCursor}`,
        )
        .set('Cookie', manager.cookie)
        .expect(200);
      const p2 = page2.body as { rows: { status: string }[] };
      expect(p2.rows).toHaveLength(1);
      expect(p2.rows[0].status).toBe('FAILED');
    } finally {
      await receiver.close();
    }
  });

  it('RetentionJob deletes WebhookDelivery rows older than 7 days and keeps recent rows', async () => {
    const app = await startApp();
    const manager = await asRole(app, 'MANAGER');
    const prisma = app.get(PrismaService);
    const retention = app.get(RetentionJob);

    const created = await request(app.getHttpServer())
      .post('/api/v1/webhooks')
      .set('Cookie', manager.cookie)
      .send({ name: 'Retention Hook', url: 'https://hooks.example.com/ret' })
      .expect(201);
    const endpointId = (created.body as { id: string }).id;

    const now = new Date('2026-12-10T12:00:00.000Z');
    const eightDaysAgo = new Date('2026-12-02T11:59:59.000Z');
    const twoDaysAgo = new Date('2026-12-08T12:00:00.000Z');

    await prisma.webhookDelivery.createMany({
      data: [
        {
          endpointId,
          eventId: 'evt_old',
          status: 'FAILED',
          httpStatus: 503,
          attempts: 1,
          latencyMs: 120,
          error: 'HTTP 503',
          createdAt: eightDaysAgo,
        },
        {
          endpointId,
          eventId: 'evt_recent',
          status: 'DELIVERED',
          httpStatus: 200,
          attempts: 1,
          latencyMs: 35,
          error: null,
          createdAt: twoDaysAgo,
        },
      ],
    });

    await retention.tick(now);

    const remaining = await prisma.webhookDelivery.findMany({
      where: { endpointId },
    });
    expect(remaining.map((r) => r.eventId)).toEqual(['evt_recent']);
  });
});
