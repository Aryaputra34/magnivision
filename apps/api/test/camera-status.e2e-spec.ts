import { INestApplication } from '@nestjs/common';
import Redis from 'ioredis';
import request from 'supertest';
import { App } from 'supertest/types';
import { createTestApp } from './app';
import { asRole } from './helpers/auth';
import { flushRedis, ownerQuery, resetDb } from './setup/db';

type Body = {
  status: {
    state: string;
    lastFrameAt: number | null;
    useCases: Record<
      string,
      {
        state: string;
        fps: number;
        appliedVersion: number | null;
        configError: string | null;
        live: unknown;
      }
    >;
  } | null;
};

describe('camera status and the latest frame', () => {
  let app: INestApplication<App>;
  let redis: Redis;
  let cookie: string;

  const http = () => request(app.getHttpServer());
  const seedCamera = (id: string) =>
    ownerQuery(
      `INSERT INTO "Camera" ("id", "name", "sourceType", "mainStreamUrlEnc", "updatedAt")
       VALUES ($1, $1, 'FILE', 'enc', now())`,
      id,
    );
  const status = (over: Record<string, string> = {}) => ({
    state: 'running',
    fps: '4.9',
    lastFrameAt: '1760000000000',
    engineGroup: 'default',
    bootId: 'abc',
    restarts: '2',
    useCases: JSON.stringify({
      cashier_presence: {
        state: 'running',
        fps: 2.0,
        appliedVersion: 13,
        configError: null,
        live: { people: 1 },
      },
    }),
    updatedAt: '1760000000500',
    ...over,
  });

  beforeEach(async () => {
    await resetDb();
    await flushRedis();
    redis = new Redis(process.env.REDIS_URL as string);
    app = await createTestApp();
    ({ cookie } = await asRole(app, 'USER'));
    await seedCamera('cam_a');
    await seedCamera('cam_b');
  });

  afterEach(async () => {
    await app.close();
    await redis.quit();
  });

  it('a camera with a multi-usecase status hash → online true and parsed numbers; without one → online false, status null', async () => {
    await redis.hset('cam:cam_a:status', status());

    const a = await http()
      .get('/api/v1/cameras/cam_a/status')
      .set('Cookie', cookie)
      .expect(200);
    expect(a.body).toEqual({
      online: true,
      status: {
        state: 'running',
        fps: 4.9,
        lastFrameAt: 1760000000000,
        restarts: 2,
        updatedAt: 1760000000500,
        useCases: {
          cashier_presence: {
            state: 'running',
            fps: 2,
            appliedVersion: 13,
            configError: null,
            live: { people: 1 },
          },
        },
      },
    });

    const b = await http()
      .get('/api/v1/cameras/cam_b/status')
      .set('Cookie', cookie)
      .expect(200);
    expect(b.body).toEqual({ online: false, status: null });

    await http()
      .get('/api/v1/cameras/nope/status')
      .set('Cookie', cookie)
      .expect(404);
  });

  it('defensive fallback: legacy single-use-case status hash (without useCases field) is wrapped into useCases[useCase]', async () => {
    await redis.hset('cam:cam_a:status', {
      state: 'starting',
      fps: '4.5',
      lastFrameAt: '',
      appliedVersion: '',
      configError: 'v13 rejected: bad',
      useCase: 'cashier_presence',
      restarts: '1',
      live: '{"clerkPresent":true}',
      updatedAt: '1760000000500',
    });
    const res = await http()
      .get('/api/v1/cameras/cam_a/status')
      .set('Cookie', cookie)
      .expect(200);
    expect((res.body as Body).status).toEqual({
      state: 'starting',
      fps: 4.5,
      lastFrameAt: null,
      restarts: 1,
      updatedAt: 1760000000500,
      useCases: {
        cashier_presence: {
          state: 'starting',
          fps: 4.5,
          appliedVersion: null,
          configError: 'v13 rejected: bad',
          live: { clerkPresent: true },
        },
      },
    });
  });

  it('as USER, GET /camera-status lists every camera', async () => {
    await redis.hset('cam:cam_b:status', status());
    const res = await http()
      .get('/api/v1/camera-status')
      .set('Cookie', cookie)
      .expect(200);
    expect(res.body).toEqual([
      { cameraId: 'cam_a', online: false, status: null },
      {
        cameraId: 'cam_b',
        online: true,
        status: {
          state: 'running',
          fps: 4.9,
          lastFrameAt: 1760000000000,
          restarts: 2,
          updatedAt: 1760000000500,
          useCases: {
            cashier_presence: {
              state: 'running',
              fps: 2,
              appliedVersion: 13,
              configError: null,
              live: { people: 1 },
            },
          },
        },
      },
    ]);
    await http().get('/api/v1/camera-status').expect(401);
  });

  it('GET /cameras/:id/frame returns the stored bytes as image/jpeg with no-store; 404 when the key is missing or the camera is unknown', async () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x80, 0xff]);
    await redis.set('cam:cam_a:frame', jpeg);
    await redis.set('cam:ghost:frame', jpeg);

    const res = await http()
      .get('/api/v1/cameras/cam_a/frame')
      .set('Cookie', cookie)
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect(res.headers['content-type']).toMatch(/^image\/jpeg/);
    expect(res.headers['cache-control']).toBe('no-store');
    expect((res.body as Buffer).equals(jpeg)).toBe(true);

    await http()
      .get('/api/v1/cameras/cam_b/frame')
      .set('Cookie', cookie)
      .expect(404);
    await http()
      .get('/api/v1/cameras/ghost/frame')
      .set('Cookie', cookie)
      .expect(404);
  });

  it('an invalid useCases JSON field reads as {}', async () => {
    await redis.hset('cam:cam_a:status', status({ useCases: 'not json' }));
    await redis.hset('cam:cam_b:status', status({ useCases: '[1,2]' }));
    const a = await http()
      .get('/api/v1/cameras/cam_a/status')
      .set('Cookie', cookie)
      .expect(200);
    expect((a.body as Body).status?.useCases).toEqual({});
    const b = await http()
      .get('/api/v1/cameras/cam_b/status')
      .set('Cookie', cookie)
      .expect(200);
    expect((b.body as Body).status?.useCases).toEqual({});
  });
});
