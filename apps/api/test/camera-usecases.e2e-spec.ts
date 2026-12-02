import { INestApplication } from '@nestjs/common';
import Redis from 'ioredis';
import request from 'supertest';
import { App } from 'supertest/types';
import { PrismaService } from '../src/prisma/prisma.service';
import { createTestApp } from './app';
import { asRole } from './helpers/auth';
import { validSettings } from './helpers/settings';
import { flushRedis, ownerQuery, resetDb } from './setup/db';

describe('/api/v1/cameras/:id/usecases', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let superadmin: string;
  let manager: string;
  let user: string;

  const http = () => request(app.getHttpServer());

  const attach = (
    useCase: string,
    over: Record<string, unknown> = {},
    cookie = superadmin,
    cameraId = 'cam_multi',
  ) =>
    http()
      .post(`/api/v1/cameras/${cameraId}/usecases`)
      .set('Cookie', cookie)
      .send({
        useCase,
        settings: validSettings(useCase),
        ...over,
      });

  beforeEach(async () => {
    await resetDb();
    await flushRedis();
    app = await createTestApp();
    prisma = app.get(PrismaService);
    superadmin = (await asRole(app, 'SUPERADMIN')).cookie;
    manager = (await asRole(app, 'MANAGER')).cookie;
    user = (await asRole(app, 'USER')).cookie;

    await http()
      .post('/api/v1/cameras')
      .set('Cookie', superadmin)
      .send({
        id: 'cam_multi',
        name: 'Multi Cam',
        sourceType: 'RTSP',
        mainStreamUrl: 'rtsp://10.1.2.3/main',
      })
      .expect(201);
  });

  afterEach(async () => {
    await app.close();
  });

  it('SUPERADMIN attaches use cases, uses defaultFps when omitted, rejects duplicates (409 USE_CASE_ALREADY_ATTACHED) and MANAGER (403)', async () => {
    await attach('vehicle_gate', {}, manager).expect(403);
    await attach('vehicle_gate', {}, user).expect(403);

    const sub = new Redis(process.env.REDIS_URL as string);
    const notices: string[] = [];
    sub.on('message', (_c, m: string) => notices.push(m));
    await sub.subscribe('cfg:changed');
    try {
      const res = await attach('vehicle_gate').expect(201);
      expect(res.body).toMatchObject({
        useCase: 'vehicle_gate',
        enabled: true,
        targetFps: 5,
        activeVersion: 1,
      });

      const dup = await attach('vehicle_gate').expect(409);
      expect(dup.body).toMatchObject({ code: 'USE_CASE_ALREADY_ATTACHED' });

      for (let i = 0; i < 100 && notices.length < 1; i++) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(notices).toContain(
        '{"cameraId":"cam_multi","useCase":"vehicle_gate","version":1}',
      );
    } finally {
      await sub.quit();
    }

    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'camera_usecase.attach', entityId: 'cam_multi' },
    });
    expect(audit.after).toMatchObject({ useCase: 'vehicle_gate' });
  });

  it('enforces SiteSettings.maxUseCasesPerCamera on enabled use cases (disabled ones do not count) and supports soft lowering', async () => {
    // Lower limit to 2
    await http()
      .patch('/api/v1/site-settings')
      .set('Cookie', superadmin)
      .send({ maxUseCasesPerCamera: 2 })
      .expect(200);

    await attach('vehicle_gate').expect(201);
    await attach('cashier_presence').expect(201);

    // 3rd enabled use case is refused
    const blocked = await attach('restaurant_counter').expect(409);
    expect(blocked.body).toMatchObject({ code: 'MAX_USE_CASES_REACHED' });

    // Attaching disabled is allowed
    await attach('restaurant_counter', { enabled: false }).expect(201);

    // Soft lowering below current active count (2 -> 1) is allowed
    await http()
      .patch('/api/v1/site-settings')
      .set('Cookie', superadmin)
      .send({ maxUseCasesPerCamera: 1 })
      .expect(200);

    // Enabling the disabled use case while already at/above limit is refused
    const enableBlocked = await http()
      .patch('/api/v1/cameras/cam_multi/usecases/restaurant_counter')
      .set('Cookie', manager)
      .send({ enabled: true })
      .expect(409);
    expect(enableBlocked.body).toMatchObject({ code: 'MAX_USE_CASES_REACHED' });
  });

  it('MANAGER can toggle enabled without deleting config versions, but changing targetFps requires SUPERADMIN', async () => {
    await attach('cashier_presence', { targetFps: 3 }).expect(201);

    // MANAGER cannot change targetFps
    const denied = await http()
      .patch('/api/v1/cameras/cam_multi/usecases/cashier_presence')
      .set('Cookie', manager)
      .send({ targetFps: 6 })
      .expect(403);
    expect(denied.body).toMatchObject({
      code: 'ROLE_REQUIRED',
      errors: [{ path: '/targetFps', message: 'needs SUPERADMIN' }],
    });

    // MANAGER toggles enabled OFF -> config version remains intact
    const off = await http()
      .patch('/api/v1/cameras/cam_multi/usecases/cashier_presence')
      .set('Cookie', manager)
      .send({ enabled: false })
      .expect(200);
    expect(off.body).toMatchObject({ enabled: false, activeVersion: 1 });

    await http()
      .get('/api/v1/cameras/cam_multi/usecases/cashier_presence/config')
      .set('Cookie', manager)
      .expect(200);

    // SUPERADMIN updates targetFps and toggles back ON
    const on = await http()
      .patch('/api/v1/cameras/cam_multi/usecases/cashier_presence')
      .set('Cookie', superadmin)
      .send({ enabled: true, targetFps: 6 })
      .expect(200);
    expect(on.body).toMatchObject({ enabled: true, targetFps: 6 });
  });

  it('SUPERADMIN detaches a use case → deletes CameraUseCase & config versions while preserving historical events', async () => {
    await attach('vehicle_gate').expect(201);
    await ownerQuery(
      `INSERT INTO "Event" (id, time, "cameraId", "useCase", type, severity, "schemaVersion", data)
       VALUES ('evt_keep_1', now(), 'cam_multi', 'vehicle_gate', 'vehicle_crossing', 'info', 1, '{}')`,
    );

    await http()
      .delete('/api/v1/cameras/cam_multi/usecases/vehicle_gate')
      .set('Cookie', manager)
      .expect(403);

    await http()
      .delete('/api/v1/cameras/cam_multi/usecases/vehicle_gate')
      .set('Cookie', superadmin)
      .expect(204);

    expect(await prisma.cameraUseCase.count()).toBe(0);
    expect(await prisma.cameraUseCaseConfigVersion.count()).toBe(0);
    expect(await prisma.event.count({ where: { id: 'evt_keep_1' } })).toBe(1);

    await http()
      .delete('/api/v1/cameras/cam_multi/usecases/vehicle_gate')
      .set('Cookie', superadmin)
      .expect(404);
  });
});
