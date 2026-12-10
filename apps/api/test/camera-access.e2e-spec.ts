import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INestApplication } from '@nestjs/common';
import Redis from 'ioredis';
import { io, type Socket } from 'socket.io-client';
import request from 'supertest';
import { App } from 'supertest/types';
import { StatusBroadcaster } from '../src/live/status-broadcaster';
import { PrismaService } from '../src/prisma/prisma.service';
import { REDIS } from '../src/redis/redis.module';
import { createTestApp, listenTestApp } from './app';
import { asRole } from './helpers/auth';
import { validSettings } from './helpers/settings';
import { flushRedis, ownerQuery, resetDb } from './setup/db';

const URL_MAIN = 'rtsp://admin:pw@10.0.0.1:554/main';

describe('camera grouping & per-user RBAC (P2C)', () => {
  let app: INestApplication<App>;
  let base: string;
  let prisma: PrismaService;
  let redis: Redis;
  let sockets: Socket[];
  let snapDir: string;

  beforeEach(async () => {
    await resetDb();
    await flushRedis();
    sockets = [];
    snapDir = await mkdtemp(join(tmpdir(), 'mv-rbac-snap-'));
    app = await createTestApp({
      GOTENBERG_URL: 'http://127.0.0.1:3999',
      SNAPSHOT_DIR: snapDir,
    });
    base = await listenTestApp(app);
    prisma = app.get(PrismaService);
    redis = app.get<Redis>(REDIS);
  });

  afterEach(async () => {
    for (const s of sockets) s.close();
    await app.close();
    await rm(snapDir, { recursive: true, force: true });
  });

  const http = () => request(app.getHttpServer());

  async function createCamera(cookie: string, id: string, name: string) {
    await http()
      .post('/api/v1/cameras')
      .set('Cookie', cookie)
      .send({
        id,
        name,
        sourceType: 'RTSP',
        mainStreamUrl: URL_MAIN,
        useCases: [
          {
            useCase: 'cashier_presence',
            settings: validSettings('cashier_presence'),
          },
        ],
      })
      .expect(201);
  }

  async function seedEvent(id: string, cameraId: string, snapshotPath: string) {
    await ownerQuery(
      `INSERT INTO "Event" ("id", "time", "cameraId", "useCase", "type", "severity", "schemaVersion", "snapshotPath", "data")
       VALUES ($1, '2026-12-09T05:00:00.000Z'::timestamptz, $2, 'cashier_presence', 'cashier_unattended', 'warning', 1, $3, '{"durationSec":15}')`,
      id,
      cameraId,
      snapshotPath,
    );
  }

  const connectWs = (cookie: string): Promise<Socket> =>
    new Promise((resolve, reject) => {
      const s = io(base, {
        path: '/ws',
        transports: ['websocket'],
        reconnection: false,
        extraHeaders: { Cookie: cookie },
      });
      sockets.push(s);
      s.once('connect', () => resolve(s));
      s.once('connect_error', reject);
    });

  it('enforces 1-camera-max-1-group with auto-move and Model B strict scoping across REST, media, auth/check, exports, and WS', async () => {
    const { cookie: saCookie } = await asRole(app, 'SUPERADMIN');
    const { cookie: mgrCookie } = await asRole(app, 'MANAGER');
    const { cookie: userCookie, user } = await asRole(app, 'USER');

    await createCamera(saCookie, 'cam_a', 'Cam A');
    await createCamera(saCookie, 'cam_b', 'Cam B');
    await createCamera(saCookie, 'cam_c', 'Cam C');

    // New USER defaults to allCamerasAccess=true -> sees all 3 cameras
    const defaultCams = await http()
      .get('/api/v1/cameras')
      .set('Cookie', userCookie)
      .expect(200);
    expect((defaultCams.body as { id: string }[]).map((c) => c.id)).toEqual([
      'cam_a',
      'cam_b',
      'cam_c',
    ]);

    // Create grup1=[cam_a, cam_b] and grup2=[cam_b, cam_c] -> cam_b auto-moves to grup2
    const g1 = (
      await http()
        .post('/api/v1/camera-groups')
        .set('Cookie', mgrCookie)
        .send({ name: 'Grup 1', cameraIds: ['cam_a', 'cam_b'] })
        .expect(201)
    ).body as { id: string; cameraIds: string[] };
    expect(g1.cameraIds).toEqual(['cam_a', 'cam_b']);

    // Duplicate group name -> 409 CAMERA_GROUP_NAME_TAKEN
    const dup = await http()
      .post('/api/v1/camera-groups')
      .set('Cookie', mgrCookie)
      .send({ name: 'Grup 1' })
      .expect(409);
    expect((dup.body as { code: string }).code).toBe('CAMERA_GROUP_NAME_TAKEN');

    const g2 = (
      await http()
        .post('/api/v1/camera-groups')
        .set('Cookie', mgrCookie)
        .send({ name: 'Grup 2', cameraIds: ['cam_b', 'cam_c'] })
        .expect(201)
    ).body as { id: string; cameraIds: string[] };
    expect(g2.cameraIds).toEqual(['cam_b', 'cam_c']);

    // Move cam_b back into grup1 so grup1=[cam_a, cam_b] and grup2=[cam_c]
    const g1Updated = (
      await http()
        .put(`/api/v1/camera-groups/${g1.id}/cameras`)
        .set('Cookie', mgrCookie)
        .send({ cameraIds: ['cam_a', 'cam_b'] })
        .expect(200)
    ).body as { cameraIds: string[] };
    expect(g1Updated.cameraIds).toEqual(['cam_a', 'cam_b']);

    // Scope USER under Model B: allCamerasAccess=false, cameraIds=[cam_a, cam_c], groupIds=[grup1]
    const access = (
      await http()
        .put(`/api/v1/users/${user.id}/camera-access`)
        .set('Cookie', mgrCookie)
        .send({
          allCamerasAccess: false,
          cameraIds: ['cam_a', 'cam_c'],
          groupIds: [g1.id],
        })
        .expect(200)
    ).body as {
      allCamerasAccess: boolean;
      cameraIds: string[];
      groupIds: string[];
      effectiveCameraIds: string[];
    };
    expect(access).toMatchObject({
      allCamerasAccess: false,
      cameraIds: ['cam_a', 'cam_c'],
      groupIds: [g1.id],
      effectiveCameraIds: ['cam_a', 'cam_c'],
    });

    // Cameras list: sees cam_a (with groupId=g1.id) and cam_c (with groupId masked to null since g2 not assigned)
    const scopedCams = (
      await http().get('/api/v1/cameras').set('Cookie', userCookie).expect(200)
    ).body as { id: string; groupId: string | null }[];
    expect(scopedCams.map((c) => ({ id: c.id, groupId: c.groupId }))).toEqual([
      { id: 'cam_a', groupId: g1.id },
      { id: 'cam_c', groupId: null },
    ]);

    // Camera groups: sees ONLY grup1, and inside grup1 ONLY cam_a (cam_b is hidden!)
    const scopedGroups = (
      await http()
        .get('/api/v1/camera-groups')
        .set('Cookie', userCookie)
        .expect(200)
    ).body as { id: string; cameraIds: string[]; userIds?: string[] }[];
    expect(scopedGroups).toHaveLength(1);
    expect(scopedGroups[0].id).toBe(g1.id);
    expect(scopedGroups[0].cameraIds).toEqual(['cam_a']);
    expect(scopedGroups[0].userIds).toBeUndefined();

    // Single-camera endpoints out of scope -> 404
    await http()
      .get('/api/v1/cameras/cam_b')
      .set('Cookie', userCookie)
      .expect(404);
    await http()
      .get('/api/v1/cameras/cam_b/status')
      .set('Cookie', userCookie)
      .expect(404);
    await http()
      .get('/api/v1/cameras/cam_b/frame')
      .set('Cookie', userCookie)
      .expect(404);
    await http()
      .get('/api/v1/cameras/cam_b/usecases/cashier_presence/config')
      .set('Cookie', userCookie)
      .expect(404);

    // Allowed camera status & config work
    await http()
      .get('/api/v1/cameras/cam_a/status')
      .set('Cookie', userCookie)
      .expect(200);
    await http()
      .get('/api/v1/cameras/cam_a/usecases/cashier_presence/config')
      .set('Cookie', userCookie)
      .expect(200);
    const statuses = (
      await http()
        .get('/api/v1/camera-status')
        .set('Cookie', userCookie)
        .expect(200)
    ).body as { cameraId: string }[];
    expect(statuses.map((s) => s.cameraId)).toEqual(['cam_a', 'cam_c']);

    // Caddy forward_auth /api/v1/auth/check
    await http()
      .get('/api/v1/auth/check')
      .set('Cookie', userCookie)
      .set('X-Forwarded-Uri', '/media/webrtc/mv_cam_a/whep')
      .expect(204);
    await http()
      .get('/api/v1/auth/check')
      .set('Cookie', userCookie)
      .set('X-Forwarded-Uri', '/media/webrtc/mv_cam_a_sub/whep/abc-123')
      .expect(204);
    await http()
      .get('/api/v1/auth/check')
      .set('Cookie', userCookie)
      .set('X-Forwarded-Uri', '/media/webrtc/mv_cam_b/whep')
      .expect(403);
    await http()
      .get('/api/v1/auth/check')
      .set('Cookie', userCookie)
      .set('X-Forwarded-Uri', '/media/webrtc/mv_cam_b_sub/whep')
      .expect(403);

    // Seed events & snapshots for cam_a and cam_b
    await mkdir(join(snapDir, 'cam_a', '2026-12-09'), { recursive: true });
    await mkdir(join(snapDir, 'cam_b', '2026-12-09'), { recursive: true });
    await writeFile(
      join(snapDir, 'cam_a', '2026-12-09', 'evt_a.jpg'),
      Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    );
    await writeFile(
      join(snapDir, 'cam_b', '2026-12-09', 'evt_b.jpg'),
      Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    );
    await seedEvent('evt_a', 'cam_a', 'cam_a/2026-12-09/evt_a.jpg');
    await seedEvent('evt_b', 'cam_b', 'cam_b/2026-12-09/evt_b.jpg');

    // Media snapshots & clips
    await http()
      .get('/media/snapshots/cam_a/2026-12-09/evt_a.jpg')
      .set('Cookie', userCookie)
      .expect(200);
    await http()
      .get('/media/snapshots/cam_b/2026-12-09/evt_b.jpg')
      .set('Cookie', userCookie)
      .expect(404);
    await http()
      .get('/media/clips/evt_b')
      .set('Cookie', userCookie)
      .expect(404);

    // Events, reports, CSV export: silent intersection
    const from = '2026-12-09T00:00:00Z';
    const to = '2026-12-10T00:00:00Z';
    const evAll = (
      await http()
        .get('/api/v1/events')
        .query({ from, to })
        .set('Cookie', userCookie)
        .expect(200)
    ).body as { rows: { id: string }[] };
    expect(evAll.rows.map((r) => r.id)).toEqual(['evt_a']);

    const evForbidden = (
      await http()
        .get('/api/v1/events')
        .query({ from, to, cameraIds: 'cam_b' })
        .set('Cookie', userCookie)
        .expect(200)
    ).body as { rows: unknown[] };
    expect(evForbidden.rows).toEqual([]);

    const statsForbidden = (
      await http()
        .get('/api/v1/reports/events/stats')
        .query({ from, to, bucket: 'day', cameraIds: 'cam_b' })
        .set('Cookie', userCookie)
        .expect(200)
    ).body as { rows: unknown[] };
    expect(statsForbidden.rows).toEqual([]);

    const csvForbidden = await http()
      .get('/api/v1/exports/events.csv')
      .query({ from, to, cameraIds: 'cam_b' })
      .set('Cookie', userCookie)
      .expect(200);
    // Header line only (no evt_b)
    expect(csvForbidden.text).not.toContain('evt_b');

    // PDF export job: forbidden camera -> 400; omitted cameraIds -> frozen to allowed cameras
    await http()
      .post('/api/v1/exports/jobs')
      .set('Cookie', userCookie)
      .send({ period: 'day', date: '2026-12-09', cameraIds: ['cam_b'] })
      .expect(400);

    const job = (
      await http()
        .post('/api/v1/exports/jobs')
        .set('Cookie', userCookie)
        .send({ period: 'day', date: '2026-12-09' })
        .expect(202)
    ).body as { params: { cameraIds?: string[] } };
    expect(job.params.cameraIds).toEqual(['cam_a', 'cam_c']);

    // API Token with role USER retains site-wide access to all cameras
    const tok = (
      await http()
        .post('/api/v1/api-tokens')
        .set('Cookie', mgrCookie)
        .send({ name: 'pos', role: 'USER' })
        .expect(201)
    ).body as { token: string };
    const tokCams = (
      await http()
        .get('/api/v1/cameras')
        .set('Authorization', `Bearer ${tok.token}`)
        .expect(200)
    ).body as { id: string }[];
    expect(tokCams.map((c) => c.id)).toEqual(['cam_a', 'cam_b', 'cam_c']);

    // WebSocket /ws: status.snapshot & camera:<id> subscribe + live eviction
    await redis.hset('cam:cam_a:status', {
      state: 'running',
      fps: '5.0',
      restarts: '0',
      updatedAt: String(Date.now()),
      useCases: '{}',
    });
    await redis.hset('cam:cam_b:status', {
      state: 'running',
      fps: '5.0',
      restarts: '0',
      updatedAt: String(Date.now()),
      useCases: '{}',
    });

    const ws = await connectWs(userCookie);
    const ackForbidden = (await ws.emitWithAck('subscribe', {
      rooms: ['camera:cam_b'],
    })) as { ok: boolean; code?: string };
    expect(ackForbidden).toEqual({ ok: false, code: 'NOT_FOUND' });

    const ackAllowed = (await ws.emitWithAck('subscribe', {
      rooms: ['status', 'camera:cam_a'],
    })) as { ok: boolean };
    expect(ackAllowed).toEqual({ ok: true });

    const snapPromise = new Promise<{ cameras: Record<string, unknown> }>(
      (resolve) => ws.once('status.snapshot', resolve),
    );
    await app.get(StatusBroadcaster).tick();
    const snap = await snapPromise;
    expect(Object.keys(snap.cameras).sort()).toEqual(['cam_a', 'cam_c']);

    // Revoke all cameras -> 0 cameras -> POST /exports/jobs gets 403
    await http()
      .put(`/api/v1/users/${user.id}/camera-access`)
      .set('Cookie', mgrCookie)
      .send({ allCamerasAccess: false, cameraIds: [], groupIds: [] })
      .expect(200);

    await http()
      .post('/api/v1/exports/jobs')
      .set('Cookie', userCookie)
      .send({ period: 'day', date: '2026-12-09' })
      .expect(403);

    // Deleting group clears Camera.groupId cleanly
    await http()
      .delete(`/api/v1/camera-groups/${g1.id}`)
      .set('Cookie', mgrCookie)
      .expect(204);
    const camA = await prisma.camera.findUniqueOrThrow({
      where: { id: 'cam_a' },
    });
    expect(camA.groupId).toBeNull();
  });
});
