import { INestApplication } from '@nestjs/common';
import Redis from 'ioredis';
import request from 'supertest';
import { App } from 'supertest/types';
import { CFG_CHANGED_CHANNEL } from '../src/cameras/config-notifier';
import { createTestApp, TEST_ENGINE_TOKEN } from './app';
import { asRole } from './helpers/auth';
import { validSettings } from './helpers/settings';
import { flushRedis, resetDb } from './setup/db';

describe('inference schedule & engine snapshot (P2C)', () => {
  let app: INestApplication<App>;

  beforeEach(async () => {
    await resetDb();
    await flushRedis();
    app = await createTestApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const http = () => request(app.getHttpServer());

  it('MANAGER can set/reset CameraUseCase.schedule, validation rejects bad windows, and /internal/engine/cameras carries timeZone + schedule', async () => {
    const { cookie: saCookie } = await asRole(app, 'SUPERADMIN');
    const { cookie: mgrCookie } = await asRole(app, 'MANAGER');

    await http()
      .post('/api/v1/cameras')
      .set('Cookie', saCookie)
      .send({
        id: 'cam_sched',
        name: 'Scheduled Cam',
        sourceType: 'RTSP',
        mainStreamUrl: 'rtsp://admin:pw@10.0.0.1:554/main',
        useCases: [
          {
            useCase: 'cashier_presence',
            settings: validSettings('cashier_presence'),
          },
        ],
      })
      .expect(201);

    // Invalid schedules -> 400
    for (const badSchedule of [
      {
        enabled: true,
        days: [1, 2],
        windows: [{ start: '08:00', end: '08:00' }],
      },
      {
        enabled: true,
        days: [],
        windows: [{ start: '08:00', end: '22:00' }],
      },
      {
        enabled: true,
        days: [1],
        windows: [
          { start: '01:00', end: '02:00' },
          { start: '03:00', end: '04:00' },
          { start: '05:00', end: '06:00' },
          { start: '07:00', end: '08:00' },
          { start: '09:00', end: '10:00' },
        ],
      },
      {
        enabled: true,
        days: [1],
        windows: [{ start: '25:00', end: '22:00' }],
      },
    ]) {
      await http()
        .patch('/api/v1/cameras/cam_sched/usecases/cashier_presence')
        .set('Cookie', mgrCookie)
        .send({ schedule: badSchedule })
        .expect(400);
    }

    // MANAGER can update schedule (including overnight window)
    const schedule = {
      enabled: true,
      days: [5, 1, 3],
      windows: [
        { start: '08:00', end: '17:00' },
        { start: '22:00', end: '06:00' },
      ],
    };
    const patched = (
      await http()
        .patch('/api/v1/cameras/cam_sched/usecases/cashier_presence')
        .set('Cookie', mgrCookie)
        .send({ schedule })
        .expect(200)
    ).body as { schedule: typeof schedule };
    expect(patched.schedule).toEqual({
      enabled: true,
      days: [1, 3, 5],
      windows: schedule.windows,
    });

    // MANAGER still cannot change targetFps
    await http()
      .patch('/api/v1/cameras/cam_sched/usecases/cashier_presence')
      .set('Cookie', mgrCookie)
      .send({ targetFps: 10 })
      .expect(403);

    // Engine internal snapshot includes timeZone and schedule
    const snap1 = (
      await http()
        .get('/internal/engine/cameras?group=default')
        .set('Authorization', `Bearer ${TEST_ENGINE_TOKEN}`)
        .expect(200)
    ).body as {
      timeZone: string;
      cameras: {
        id: string;
        useCases: { useCase: string; schedule: unknown }[];
      }[];
    };
    expect(snap1.timeZone).toBe('Asia/Jakarta');
    expect(snap1.cameras[0].useCases[0].schedule).toEqual({
      enabled: true,
      days: [1, 3, 5],
      windows: schedule.windows,
    });

    // Changing SiteSettings.timeZone notifies cfg:changed and updates engine snapshot
    const sub = new Redis(process.env.REDIS_URL!);
    try {
      await sub.subscribe(CFG_CHANGED_CHANNEL);
      const notified = new Promise<string>((resolve) =>
        sub.once('message', (_ch, msg) => resolve(msg)),
      );
      await http()
        .patch('/api/v1/site-settings')
        .set('Cookie', saCookie)
        .send({ timeZone: 'Asia/Makassar' })
        .expect(200);
      expect(JSON.parse(await notified)).toEqual({
        cameraId: '*',
        version: null,
      });
    } finally {
      await sub.quit();
    }

    // Reset schedule back to null (24/7)
    const cleared = (
      await http()
        .patch('/api/v1/cameras/cam_sched/usecases/cashier_presence')
        .set('Cookie', mgrCookie)
        .send({ schedule: null })
        .expect(200)
    ).body as { schedule: unknown };
    expect(cleared.schedule).toBeNull();

    const snap2 = (
      await http()
        .get('/internal/engine/cameras?group=default')
        .set('Authorization', `Bearer ${TEST_ENGINE_TOKEN}`)
        .expect(200)
    ).body as {
      timeZone: string;
      cameras: { useCases: { schedule: unknown }[] }[];
    };
    expect(snap2.timeZone).toBe('Asia/Makassar');
    expect(snap2.cameras[0].useCases[0].schedule).toBeNull();
  });
});
