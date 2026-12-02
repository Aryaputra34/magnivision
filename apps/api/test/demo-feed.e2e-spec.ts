import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INestApplication } from '@nestjs/common';
import Redis from 'ioredis';
import request from 'supertest';
import { App } from 'supertest/types';
import { runDemoFeed } from '../src/demo/demo-feed';
import { seedDemo } from '../src/demo/demo-seed';
import { PrismaService } from '../src/prisma/prisma.service';
import { createTestApp, listenTestApp, TEST_ENGINE_TOKEN } from './app';
import { asRole } from './helpers/auth';
import { count } from './helpers/ingest';
import { flushRedis, ownerQuery, resetDb } from './setup/db';

jest.setTimeout(60_000);

const PASSWORD = 'demo-password-123';
const FRAMES = join(__dirname, '..', 'demo', 'frames');

async function until<T>(
  probe: () => Promise<T | false | undefined | null>,
  what: string,
  ms = 60_000,
): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

type StatusSlotMap = Record<
  string,
  {
    state: string;
    fps: number;
    appliedVersion: number | null;
    configError: string | null;
    live: Record<string, unknown>;
  }
>;

function parseSlots(hash: Record<string, string>): StatusSlotMap {
  if (!hash.useCases) return {};
  return JSON.parse(hash.useCases) as StatusSlotMap;
}

describe('demo feed', () => {
  let app: INestApplication<App>;
  let baseUrl: string;
  let redis: Redis;
  let snapshots: string;
  let runs: { stop: () => Promise<void> }[];

  beforeEach(async () => {
    await resetDb();
    await flushRedis();
    app = await createTestApp({ INGEST: 'on' });
    baseUrl = await listenTestApp(app);
    await seedDemo(app, PASSWORD);
    redis = new Redis(process.env.REDIS_URL as string);
    snapshots = await mkdtemp(join(tmpdir(), 'zoo-demo-snapshots-'));
    runs = [];
  });

  afterEach(async () => {
    for (const run of runs) await run.stop();
    await redis.quit();
    await app.close();
    await rm(snapshots, { recursive: true, force: true });
  });

  const start = (
    over: { backfillDays?: number; resyncEveryMs?: number } = {},
  ) => {
    const controller = new AbortController();
    const done = runDemoFeed({
      redisUrl: process.env.REDIS_URL as string,
      apiUrl: baseUrl,
      engineToken: TEST_ENGINE_TOKEN,
      snapshotDir: snapshots,
      framesDir: FRAMES,
      backfillDays: 0,
      seed: 42,
      tz: 'Asia/Jakarta',
      signal: controller.signal,
      silence: false,
      ...over,
    });
    const run = {
      stop: async () => {
        controller.abort();
        await done;
      },
    };
    runs.push(run);
    return run;
  };

  it('a 1-day backfill lands in Event, Interval and Metric through the ingest; a second run does not backfill again', async () => {
    const first = start({ backfillDays: 1 });
    await until(
      async () => (await redis.exists('demo:backfilled')) === 1,
      'the backfill marker',
    );
    await until(
      async () =>
        (await count('Event')) > 0 &&
        (await count('Interval')) > 0 &&
        (await count('Metric')) > 0,
      'rows in Event, Interval and Metric',
    );
    await until(async () => {
      const groups = (await redis.xinfo('GROUPS', 'events')) as unknown[][];
      const flat = groups[0] ?? [];
      const info: Record<string, unknown> = {};
      for (let i = 0; i < flat.length; i += 2)
        info[flat[i] as string] = flat[i + 1];
      return info.lag === 0 && info.pending === 0;
    }, 'the stream to drain');
    expect(await count('DeadEvent')).toBe(0);
    await first.stop();

    const before = await redis.xlen('events');
    const second = start({ backfillDays: 1 });
    await until(
      async () => (await redis.xlen('events')) > before,
      'engine_started',
    );
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    await second.stop();

    expect((await redis.xlen('events')) - before).toBeLessThan(50);
    expect(await count('DeadEvent')).toBe(0);
  }, 120_000);

  it('cam:demo_vehicle_gate:status and multi-usecase cam:demo_restaurant_hub:status report per-useCase appliedVersion and frame', async () => {
    start();

    const status = await until(async () => {
      const hash = await redis.hgetall('cam:demo_vehicle_gate:status');
      return hash.useCases ? hash : null;
    }, 'the status hash');
    const uc = await app.get(PrismaService).cameraUseCase.findUniqueOrThrow({
      where: {
        cameraId_useCase: {
          cameraId: 'demo_vehicle_gate',
          useCase: 'vehicle_gate',
        },
      },
    });

    expect(status).toMatchObject({
      state: 'running',
      engineGroup: 'demo',
    });
    expect(parseSlots(status).vehicle_gate).toMatchObject({
      state: 'running',
      appliedVersion: uc.activeVersion,
      configError: null,
    });
    expect(await redis.pttl('cam:demo_vehicle_gate:status')).toBeGreaterThan(0);

    const hubStatus = await until(async () => {
      const hash = await redis.hgetall('cam:demo_restaurant_hub:status');
      return hash.useCases ? hash : null;
    }, 'the multi-usecase hub status hash');
    expect(Object.keys(parseSlots(hubStatus)).sort()).toEqual([
      'restaurant_counter',
      'restaurant_table',
    ]);

    await until(
      async () => (await redis.exists('cam:demo_vehicle_gate:frame')) === 1,
      'the frame',
    );
    const jpeg = await redis.getBuffer('cam:demo_vehicle_gate:frame');
    expect(jpeg?.subarray(0, 2).toString('hex')).toBe('ffd8');
  });

  it('a config saved for demo_horse_riding shows in its status appliedVersion within 3 s', async () => {
    start();
    await until(async () => {
      const hash = await redis.hgetall('cam:demo_horse_riding:status');
      return parseSlots(hash).horse_riding?.appliedVersion === 1 ? hash : null;
    }, 'the first status');
    const { cookie } = await asRole(app, 'SUPERADMIN');
    const http = () => request(app.getHttpServer());
    const active = (
      await http()
        .get('/api/v1/cameras/demo_horse_riding/usecases/horse_riding/config')
        .set('Cookie', cookie)
        .expect(200)
    ).body as { settings: Record<string, unknown> };

    await http()
      .put('/api/v1/cameras/demo_horse_riding/usecases/horse_riding/config')
      .set('Cookie', cookie)
      .send({
        baseVersion: 1,
        settings: { ...active.settings, trace_length: 33 },
      })
      .expect(200);

    await until(
      async () => {
        const hash = await redis.hgetall('cam:demo_horse_riding:status');
        return parseSlots(hash).horse_riding?.appliedVersion === 2;
      },
      'appliedVersion 2',
      3_000,
    );
  });

  it('a config change whose cfg:changed notice was lost is found by the periodic resync', async () => {
    start({ resyncEveryMs: 500 });
    await until(async () => {
      const hash = await redis.hgetall('cam:demo_cashier_presence:status');
      return parseSlots(hash).cashier_presence?.appliedVersion === 1
        ? hash
        : null;
    }, 'the first status');

    await ownerQuery(
      `INSERT INTO "CameraUseCaseConfigVersion"
         ("cameraUseCaseId", "version", "settings", "schemaVersion", "authorType", "authorId", "authorName", "createdAt")
       SELECT v."cameraUseCaseId", 2, v."settings", v."schemaVersion", v."authorType", v."authorId", v."authorName", now()
       FROM "CameraUseCaseConfigVersion" v
       JOIN "CameraUseCase" cuc ON cuc.id = v."cameraUseCaseId"
       WHERE cuc."cameraId" = 'demo_cashier_presence' AND cuc."useCase" = 'cashier_presence' AND v."version" = 1`,
    );
    await ownerQuery(
      `UPDATE "CameraUseCase" SET "activeVersion" = 2
       WHERE "cameraId" = 'demo_cashier_presence' AND "useCase" = 'cashier_presence'`,
    );

    await until(
      async () => {
        const hash = await redis.hgetall('cam:demo_cashier_presence:status');
        return parseSlots(hash).cashier_presence?.appliedVersion === 2;
      },
      'appliedVersion 2 without a notice',
      5_000,
    );
  });
});
