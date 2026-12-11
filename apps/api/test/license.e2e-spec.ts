import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEV_KID,
  DEV_PRIVATE_KEY_PEM,
  encodeLicense,
  hashMachineFingerprint,
  type LicensePayloadV1,
} from '@magnivision/license';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { LicenseService } from '../src/license/license.service';
import { createTestApp, TEST_ENGINE_TOKEN } from './app';
import { asRole } from './helpers/auth';
import { validSettings } from './helpers/settings';
import { flushRedis, ownerQuery, resetDb } from './setup/db';

const MACHINE_ID = hashMachineFingerprint({
  machineId: '11112222333344445555666677778888',
  productUuid: '550e8400-e29b-41d4-a716-446655440000',
});

const VEHICLE_GATE_SETTINGS = validSettings('vehicle_gate');
const CASHIER_SETTINGS = validSettings('cashier_presence');

function signDev(overrides: Partial<LicensePayloadV1> = {}): string {
  return encodeLicense(
    {
      schemaVersion: 1,
      kid: DEV_KID,
      type: 'standard',
      licenseId: 'lic_e2e_001',
      customer: 'E2E Site',
      machineId: MACHINE_ID,
      issuedAt: '2026-01-01T00:00:00Z',
      expiresAt: '2027-01-01T00:00:00Z',
      graceDays: 14,
      maxCameras: 2,
      maxUseCasesPerCamera: 2,
      useCases: { vehicle_gate: 1 },
      features: [],
      ...overrides,
    },
    DEV_PRIVATE_KEY_PEM,
  );
}

describe('Hybrid License (e2e)', () => {
  let tempDir: string;
  let licenseFile: string;
  let machineIdFile: string;
  const apps: INestApplication<App>[] = [];

  beforeEach(async () => {
    await resetDb();
    await flushRedis();
    tempDir = mkdtempSync(join(tmpdir(), 'mv-lic-e2e-'));
    licenseFile = join(tempDir, 'license.lic');
    machineIdFile = join(tempDir, 'machine-id');
    writeFileSync(machineIdFile, `${MACHINE_ID}\n`);
  });

  afterEach(async () => {
    while (apps.length > 0) {
      await apps.pop()!.close();
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  async function startApp(extraEnv: Record<string, string> = {}) {
    const app = await createTestApp({
      LICENSE_FILE: licenseFile,
      MACHINE_ID_FILE: machineIdFile,
      LICENSE_MODE: 'dev',
      ...extraEnv,
    });
    apps.push(app);
    return app;
  }

  it('prod mode without license file stays UNLICENSED (read-only works, engine gets [], activations return 403)', async () => {
    const app = await startApp({ LICENSE_MODE: 'prod' });
    const admin = await asRole(app, 'SUPERADMIN');
    const user = await asRole(app, 'USER');

    const licAdmin = await request(app.getHttpServer())
      .get('/api/v1/license')
      .set('Cookie', admin.cookie)
      .expect(200);
    expect(licAdmin.body).toMatchObject({
      status: 'UNLICENSED',
      mode: 'prod',
      active: false,
      machineId: MACHINE_ID,
    });

    const licUser = await request(app.getHttpServer())
      .get('/api/v1/license')
      .set('Cookie', user.cookie)
      .expect(200);
    expect(licUser.body).not.toHaveProperty('machineId');

    // Engine snapshot is empty
    const snap = await request(app.getHttpServer())
      .get('/internal/engine/cameras?group=default')
      .set('Authorization', `Bearer ${TEST_ENGINE_TOKEN}`)
      .expect(200);
    expect((snap.body as { cameras: unknown[] }).cameras).toEqual([]);

    // Activating a camera is blocked
    const createRes = await request(app.getHttpServer())
      .post('/api/v1/cameras')
      .set('Cookie', admin.cookie)
      .send({
        id: 'cam_gate_1',
        name: 'Gate 1',
        sourceType: 'FILE',
        mainStreamUrl: '/videos/gate.mp4',
      })
      .expect(403);
    expect(createRes.body).toMatchObject({ code: 'LICENSE_INACTIVE' });

    // Read-only events & CSV export remain available
    const range = {
      from: '2026-06-01T00:00:00Z',
      to: '2026-06-02T00:00:00Z',
    };
    await request(app.getHttpServer())
      .get('/api/v1/events')
      .query(range)
      .set('Cookie', user.cookie)
      .expect(200);
    await request(app.getHttpServer())
      .get('/api/v1/exports/events.csv')
      .query(range)
      .set('Cookie', user.cookie)
      .expect(200);
  });

  it('enforces maxCameras, use-case license & quota, features, and soft-downgrade deterministic engine cap', async () => {
    await ownerQuery(
      `UPDATE "LicenseState" SET "lastSeenAt" = '2026-06-01T00:00:00Z'::timestamptz WHERE "id" = 1`,
    );
    const app = await startApp();
    app.get(LicenseService).setClock(() => new Date('2026-06-01T00:00:00Z'));
    const admin = await asRole(app, 'SUPERADMIN');
    const manager = await asRole(app, 'MANAGER');
    const user = await asRole(app, 'USER');

    // USER cannot install a license; MANAGER and SUPERADMIN can
    await request(app.getHttpServer())
      .put('/api/v1/license')
      .set('Cookie', user.cookie)
      .send({ license: signDev() })
      .expect(403);

    // Install Client A license as MANAGER (maxCameras=2, vehicle_gate=1, features=[])
    const installRes = await request(app.getHttpServer())
      .put('/api/v1/license')
      .set('Cookie', manager.cookie)
      .send({ license: signDev() })
      .expect(200);
    expect(installRes.body).toMatchObject({
      status: 'ACTIVE',
      customer: 'E2E Site',
      machineId: MACHINE_ID,
      maxCameras: 2,
      useCases: { vehicle_gate: 1 },
      features: [],
    });

    // GET /api/v1/usecases reflects real licensed/quota fields
    const ucRes = await request(app.getHttpServer())
      .get('/api/v1/usecases')
      .set('Cookie', admin.cookie)
      .expect(200);
    const useCases = ucRes.body as Array<{
      id: string;
      licensed: boolean;
      quota: number | null;
    }>;
    expect(useCases.find((u) => u.id === 'vehicle_gate')).toMatchObject({
      licensed: true,
      quota: 1,
    });
    expect(useCases.find((u) => u.id === 'cashier_presence')).toMatchObject({
      licensed: false,
      quota: 0,
    });

    // Create cam1 (with vehicle_gate) and cam2 (empty)
    await request(app.getHttpServer())
      .post('/api/v1/cameras')
      .set('Cookie', admin.cookie)
      .send({
        id: 'cam_1',
        name: 'Cam 1',
        sourceType: 'FILE',
        mainStreamUrl: '/videos/1.mp4',
        useCases: [
          { useCase: 'vehicle_gate', settings: VEHICLE_GATE_SETTINGS },
        ],
      })
      .expect(201);

    await request(app.getHttpServer())
      .post('/api/v1/cameras')
      .set('Cookie', admin.cookie)
      .send({
        id: 'cam_2',
        name: 'Cam 2',
        sourceType: 'FILE',
        mainStreamUrl: '/videos/2.mp4',
      })
      .expect(201);

    // Camera #3 rejected by maxCameras=2
    const cam3 = await request(app.getHttpServer())
      .post('/api/v1/cameras')
      .set('Cookie', admin.cookie)
      .send({
        id: 'cam_3',
        name: 'Cam 3',
        sourceType: 'FILE',
        mainStreamUrl: '/videos/3.mp4',
      })
      .expect(403);
    expect(cam3.body).toMatchObject({ code: 'LICENSE_QUOTA_EXCEEDED' });

    // Second vehicle_gate rejected by quota=1
    const vg2 = await request(app.getHttpServer())
      .post('/api/v1/cameras/cam_2/usecases')
      .set('Cookie', admin.cookie)
      .send({ useCase: 'vehicle_gate', settings: VEHICLE_GATE_SETTINGS })
      .expect(403);
    expect(vg2.body).toMatchObject({ code: 'LICENSE_QUOTA_EXCEEDED' });

    // Unlicensed cashier_presence rejected
    const cp = await request(app.getHttpServer())
      .post('/api/v1/cameras/cam_2/usecases')
      .set('Cookie', admin.cookie)
      .send({ useCase: 'cashier_presence', settings: CASHIER_SETTINGS })
      .expect(403);
    expect(cp.body).toMatchObject({ code: 'LICENSE_USE_CASE_NOT_LICENSED' });

    // Gated features (webhooks & pdf_export) return 403 LICENSE_FEATURE_DISABLED
    const wh = await request(app.getHttpServer())
      .post('/api/v1/webhooks')
      .set('Cookie', admin.cookie)
      .send({ name: 'ERP', url: 'https://example.com/hook' })
      .expect(403);
    expect(wh.body).toMatchObject({ code: 'LICENSE_FEATURE_DISABLED' });

    const pdf = await request(app.getHttpServer())
      .post('/api/v1/exports/jobs')
      .set('Cookie', admin.cookie)
      .send({ period: 'day', date: '2026-06-01' })
      .expect(403);
    expect(pdf.body).toMatchObject({ code: 'LICENSE_FEATURE_DISABLED' });

    // Upgrade license to vehicle_gate=2, attach on cam_2, then soft-downgrade back to vehicle_gate=1
    await request(app.getHttpServer())
      .put('/api/v1/license')
      .set('Cookie', admin.cookie)
      .send({
        license: signDev({
          licenseId: 'lic_e2e_002',
          maxCameras: 2,
          useCases: { vehicle_gate: 2 },
        }),
      })
      .expect(200);

    await request(app.getHttpServer())
      .post('/api/v1/cameras/cam_2/usecases')
      .set('Cookie', admin.cookie)
      .send({ useCase: 'vehicle_gate', settings: VEHICLE_GATE_SETTINGS })
      .expect(201);

    const downgradeRes = await request(app.getHttpServer())
      .put('/api/v1/license')
      .set('Cookie', admin.cookie)
      .send({
        license: signDev({
          licenseId: 'lic_e2e_003',
          maxCameras: 2,
          useCases: { vehicle_gate: 1 },
        }),
      })
      .expect(200);
    expect(downgradeRes.body).toMatchObject({
      overQuota: {
        useCases: {
          vehicle_gate: { used: 2, quota: 1 },
        },
      },
    });

    // Engine snapshot deterministically caps to oldest 1 vehicle_gate (cam_1)
    const cappedSnap = await request(app.getHttpServer())
      .get('/internal/engine/cameras?group=default')
      .set('Authorization', `Bearer ${TEST_ENGINE_TOKEN}`)
      .expect(200);
    const snapCams = (
      cappedSnap.body as {
        cameras: Array<{
          id: string;
          useCases: Array<{ useCase: string }>;
        }>;
      }
    ).cameras;
    expect(snapCams.find((c) => c.id === 'cam_1')?.useCases).toHaveLength(1);
    expect(snapCams.find((c) => c.id === 'cam_2')?.useCases).toHaveLength(0);
  });

  it('supports 30-day wildcard trial, grace period, expiry read-only, and clock-rollback detection', async () => {
    await ownerQuery(
      `UPDATE "LicenseState" SET "lastSeenAt" = '2026-06-05T00:00:00Z'::timestamptz WHERE "id" = 1`,
    );
    const app = await startApp();
    const licSvc = app.get(LicenseService);
    licSvc.setClock(() => new Date('2026-06-05T00:00:00Z'));
    const admin = await asRole(app, 'SUPERADMIN');

    // Wildcard trial (30 days) accepted
    const trialToken = signDev({
      type: 'trial',
      machineId: '*',
      licenseId: 'trial_e2e_01',
      issuedAt: '2026-06-01T00:00:00Z',
      expiresAt: '2026-07-01T00:00:00Z',
      graceDays: 7,
      maxCameras: 4,
      useCases: { vehicle_gate: 2 },
    });
    const trialRes = await request(app.getHttpServer())
      .put('/api/v1/license')
      .set('Cookie', admin.cookie)
      .send({ license: trialToken })
      .expect(200);
    expect(trialRes.body).toMatchObject({ status: 'ACTIVE', type: 'trial' });

    await request(app.getHttpServer())
      .post('/api/v1/cameras')
      .set('Cookie', admin.cookie)
      .send({
        id: 'cam_trial',
        name: 'Trial Cam',
        sourceType: 'FILE',
        mainStreamUrl: '/videos/trial.mp4',
      })
      .expect(201);

    // Move clock into GRACE (day 3 after expiry)
    licSvc.setClock(() => new Date('2026-07-04T00:00:00Z'));
    const graceRes = await request(app.getHttpServer())
      .get('/api/v1/license')
      .set('Cookie', admin.cookie)
      .expect(200);
    expect(graceRes.body).toMatchObject({ status: 'GRACE', active: true });
    const graceSnap = await request(app.getHttpServer())
      .get('/internal/engine/cameras?group=default')
      .set('Authorization', `Bearer ${TEST_ENGINE_TOKEN}`)
      .expect(200);
    expect((graceSnap.body as { cameras: unknown[] }).cameras).toHaveLength(1);

    // Move clock past GRACE -> EXPIRED (engine [], read-only still 200)
    licSvc.setClock(() => new Date('2026-07-10T00:00:00Z'));
    const expRes = await request(app.getHttpServer())
      .get('/api/v1/license')
      .set('Cookie', admin.cookie)
      .expect(200);
    expect(expRes.body).toMatchObject({ status: 'EXPIRED', active: false });
    const expSnap = await request(app.getHttpServer())
      .get('/internal/engine/cameras?group=default')
      .set('Authorization', `Bearer ${TEST_ENGINE_TOKEN}`)
      .expect(200);
    expect((expSnap.body as { cameras: unknown[] }).cameras).toEqual([]);
    await request(app.getHttpServer())
      .get('/api/v1/events')
      .query({ from: '2026-06-01T00:00:00Z', to: '2026-06-02T00:00:00Z' })
      .set('Cookie', admin.cookie)
      .expect(200);

    // Simulate clock rollback > 24h behind DB lastSeenAt
    await ownerQuery(
      `UPDATE "LicenseState" SET "lastSeenAt" = '2026-06-20T00:00:00Z' WHERE "id" = 1`,
    );
    licSvc.setClock(() => new Date('2026-06-15T00:00:00Z'));
    const tamperRes = await request(app.getHttpServer())
      .get('/api/v1/license')
      .set('Cookie', admin.cookie)
      .expect(200);
    expect(tamperRes.body).toMatchObject({
      status: 'CLOCK_TAMPERED',
      active: false,
      clockTampered: true,
    });
    const tamperSnap = await request(app.getHttpServer())
      .get('/internal/engine/cameras?group=default')
      .set('Authorization', `Bearer ${TEST_ENGINE_TOKEN}`)
      .expect(200);
    expect((tamperSnap.body as { cameras: unknown[] }).cameras).toEqual([]);
  });
});
