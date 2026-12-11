import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { readHostFingerprintFiles, readHostIdsV2 } from '@magnivision/license';
import { PrismaPg } from '@prisma/adapter-pg';
import Redis from 'ioredis';
import { normalizeUsername } from './auth/auth.service';
import { hashPassword, MIN_PASSWORD_LENGTH } from './auth/password';
import { PrismaClient } from './generated/prisma/client';

type NewSuperadmin = { username: string; name: string; password: string };

/** Creates a SUPERADMIN and returns its id. Throws when the username exists or the password is short. */
export async function createSuperadmin(
  prisma: PrismaClient,
  input: NewSuperadmin,
): Promise<string> {
  const username = normalizeUsername(input.username);
  if (!username) throw new Error('username is required');
  if (!input.name.trim()) throw new Error('name is required');
  if (input.password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(
      `password must be at least ${MIN_PASSWORD_LENGTH} characters`,
    );
  }
  if (await prisma.user.findUnique({ where: { username } })) {
    throw new Error(`user "${username}" already exists`);
  }
  const user = await prisma.user.create({
    data: {
      username,
      name: input.name.trim(),
      passwordHash: await hashPassword(input.password),
      role: 'SUPERADMIN',
    },
  });
  return user.id;
}

/** Resets an existing user's password and returns its id. */
export async function resetPassword(
  prisma: PrismaClient,
  input: { username: string; password: string },
): Promise<string> {
  const username = normalizeUsername(input.username);
  if (!username) throw new Error('username is required');
  if (input.password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(
      `password must be at least ${MIN_PASSWORD_LENGTH} characters`,
    );
  }
  const user = await prisma.user.findUnique({ where: { username } });
  if (!user) throw new Error(`user "${username}" not found`);
  await prisma.user.update({
    where: { id: user.id },
    data: { passwordHash: await hashPassword(input.password) },
  });
  return user.id;
}

function arg(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

const USAGE = [
  'usage: MV_ADMIN_PASSWORD=... node dist/cli.js create-superadmin --username <u> --name <n>',
  '       MV_ADMIN_PASSWORD=... node dist/cli.js reset-password --username <u>',
  '       MV_DEMO=on DEMO_PASSWORD=... node dist/cli.js demo-seed',
  '       node dist/cli.js demo-feed [--backfill-days N]',
  '       node dist/cli.js write-machine-id [--out <path>] [--host-ids-out <path>] [--machine-id-path <path>] [--product-uuid-path <path>] [--nvidia-gpus-dir <path>]',
  '       node dist/cli.js machine-id [--file <path>]',
  '       node dist/cli.js host-ids [--file <path>]',
].join('\n');

async function createSuperadminCommand(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const username = arg(args, '--username');
  const name = arg(args, '--name');
  const password = env.MV_ADMIN_PASSWORD;
  const databaseUrl = env.DATABASE_URL;
  if (!username || !name || !password || !databaseUrl) {
    console.error(
      `${USAGE}\nDATABASE_URL and MV_ADMIN_PASSWORD must be set in the environment.`,
    );
    return 1;
  }
  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: databaseUrl }),
  });
  try {
    console.log(await createSuperadmin(prisma, { username, name, password }));
    return 0;
  } catch (err) {
    console.error((err as Error).message);
    return 1;
  } finally {
    await prisma.$disconnect();
  }
}

async function clearAuthRedisState(
  redisUrl: string,
  userId: string,
  username: string,
): Promise<void> {
  const redis = new Redis(redisUrl, {
    maxRetriesPerRequest: 1,
    connectTimeout: 3000,
    lazyConnect: true,
  });
  try {
    await redis.connect();
    const userKey = `usess:${userId}`;
    const hashes = await redis.smembers(userKey);
    const keys = [
      ...hashes.map((h) => `sess:${h}`),
      userKey,
      `loginfail:${normalizeUsername(username)}`,
    ];
    await redis.del(...keys);
  } catch (err) {
    console.warn(
      `password updated, but failed to clear Redis sessions/lockout: ${(err as Error).message}`,
    );
  } finally {
    redis.disconnect();
  }
}

async function resetPasswordCommand(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const username = arg(args, '--username');
  const password = env.MV_ADMIN_PASSWORD;
  const databaseUrl = env.DATABASE_URL;
  if (!username || !password || !databaseUrl) {
    console.error(
      `${USAGE}\nDATABASE_URL and MV_ADMIN_PASSWORD must be set in the environment.`,
    );
    return 1;
  }
  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: databaseUrl }),
  });
  try {
    const userId = await resetPassword(prisma, { username, password });
    if (env.REDIS_URL) {
      await clearAuthRedisState(env.REDIS_URL, userId, username);
    }
    console.log(userId);
    return 0;
  } catch (err) {
    console.error((err as Error).message);
    return 1;
  } finally {
    await prisma.$disconnect();
  }
}

/**
 * Creates the demo cameras and users. Refuses unless MV_DEMO=on, so known-password users cannot
 * appear on a real site by accident, and refuses a short DEMO_PASSWORD, both before anything is built.
 */
async function demoSeedCommand(env: NodeJS.ProcessEnv): Promise<number> {
  if (env.MV_DEMO !== 'on') {
    console.error('demo-seed runs only with MV_DEMO=on');
    return 1;
  }
  const password = env.DEMO_PASSWORD ?? '';
  if (password.length < MIN_PASSWORD_LENGTH) {
    console.error(
      `DEMO_PASSWORD must be at least ${MIN_PASSWORD_LENGTH} characters`,
    );
    return 1;
  }
  // loaded here so create-superadmin does not start the whole application graph
  const { NestFactory } = await import('@nestjs/core');
  const { AppModule } = await import('./app.module.js');
  const { loadEnv } = await import('./config/env.js');
  const { seedDemo } = await import('./demo/demo-seed.js');
  const app = await NestFactory.createApplicationContext(
    AppModule.forRoot(loadEnv({ ...env, INGEST: 'off', JOBS: 'off' })),
    { logger: ['error', 'warn'] },
  );
  try {
    const created = await seedDemo(app, password);
    console.log(
      `demo-seed: created ${created.cameras.length} cameras and ${created.users.length} users`,
    );
    return 0;
  } catch (err) {
    console.error((err as Error).message);
    return 1;
  } finally {
    await app.close();
  }
}

/**
 * Plays the engine for the demo cameras until SIGINT or SIGTERM: history once per Redis volume,
 * then live messages, status and frames. Reads REDIS_URL, API_URL, ENGINE_TOKEN, SNAPSHOT_DIR
 * and DEMO_SEED from the environment.
 */
async function demoFeedCommand(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const redisUrl = env.REDIS_URL;
  const apiUrl = env.API_URL;
  const engineToken = env.ENGINE_TOKEN;
  if (!redisUrl || !apiUrl || !engineToken) {
    console.error(
      `${USAGE}\nREDIS_URL, API_URL and ENGINE_TOKEN must be set in the environment.`,
    );
    return 1;
  }
  const days = Number(arg(args, '--backfill-days') ?? 0);
  if (!Number.isInteger(days) || days < 0 || days > 60) {
    console.error('--backfill-days must be a whole number from 0 to 60');
    return 1;
  }
  const { runDemoFeed } = await import('./demo/demo-feed.js');
  const controller = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => controller.abort());
  }
  try {
    await runDemoFeed({
      redisUrl,
      apiUrl: apiUrl.replace(/\/+$/, ''),
      engineToken,
      snapshotDir: env.SNAPSHOT_DIR || null,
      framesDir: join(__dirname, '..', 'demo', 'frames'),
      backfillDays: days,
      seed: Number(env.DEMO_SEED ?? 42),
      // shortcut: the demo's fake opening hours stay in Jakarta time; read site settings if a demo needs another zone
      tz: 'Asia/Jakarta',
      signal: controller.signal,
    });
    return 0;
  } catch (err) {
    console.error((err as Error).message);
    return 1;
  }
}

/** Writes `content` to `outPath` through a temp file and rename, world-readable for the non-root API. */
function writeFileAtomic(outPath: string, content: string): void {
  mkdirSync(dirname(outPath), { recursive: true });
  const tmpPath = `${outPath}.tmp.${process.pid}`;
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o644 });
  try {
    chmodSync(tmpPath, 0o644);
  } catch {
    // chmod may be a no-op on Windows
  }
  renameSync(tmpPath, outPath);
}

/**
 * Runs inside the root `machine-id-init` container on Linux to hash read-only host identity files
 * (`/etc/machine-id`, `/sys/class/dmi/id/product_uuid`, NVIDIA GPU UUIDs) for the non-root API:
 * the legacy v1 SHA-256 machineId and the v2 per-component host IDs (host-ids.json).
 */
function writeMachineIdCommand(args: string[], env: NodeJS.ProcessEnv): number {
  const outPath =
    arg(args, '--out') ?? env.MACHINE_ID_FILE ?? '/run/mv-machine/machine-id';
  const hostIdsOutPath =
    arg(args, '--host-ids-out') ??
    env.HOST_IDS_FILE ??
    '/run/mv-machine/host-ids.json';
  const machineIdPath = arg(args, '--machine-id-path') ?? '/host/machine-id';
  const productUuidPath =
    arg(args, '--product-uuid-path') ?? '/host/product-uuid';
  const nvidiaGpusDir =
    arg(args, '--nvidia-gpus-dir') ?? '/host/proc-driver/nvidia/gpus';

  const fingerprint = readHostFingerprintFiles({
    machineIdPath,
    productUuidPath,
  });
  if (!fingerprint) {
    console.error(
      `write-machine-id: could not read host identity from ${machineIdPath} or ${productUuidPath}`,
    );
    return 1;
  }

  writeFileAtomic(outPath, `${fingerprint.machineId}\n`);
  console.log(
    `write-machine-id: wrote ${outPath} (sources: ${fingerprint.sources.join(', ')})`,
  );

  const hostIds = readHostIdsV2({
    machineIdPath,
    productUuidPath,
    nvidiaGpusDir,
  });
  if (!hostIds) {
    // e.g. only a placeholder product_uuid: v1 still works, v2 licenses cannot bind to this host
    console.error(
      `write-machine-id: no usable v2 host component; ${hostIdsOutPath} not written`,
    );
    return 0;
  }
  writeFileAtomic(hostIdsOutPath, `${JSON.stringify(hostIds)}\n`);
  const components = [
    hostIds.machineId ? 'machine-id' : null,
    hostIds.productUuid ? 'product-uuid' : null,
    hostIds.gpus ? `gpu x${hostIds.gpus.length}` : null,
  ].filter(Boolean);
  console.log(
    `write-machine-id: wrote ${hostIdsOutPath} (components: ${components.join(', ')})`,
  );
  return 0;
}

/** Prints this host's v2 host IDs JSON (from HOST_IDS_FILE or directly from host identity files). */
function hostIdsCommand(args: string[], env: NodeJS.ProcessEnv): number {
  const filePath =
    arg(args, '--file') ?? env.HOST_IDS_FILE ?? '/run/mv-machine/host-ids.json';
  try {
    const value = readFileSync(filePath, 'utf8').trim();
    if (value) {
      console.log(value);
      return 0;
    }
  } catch {
    // fall through to direct host probe
  }

  const hostIds = readHostIdsV2({
    machineIdPath: '/etc/machine-id',
    productUuidPath: '/sys/class/dmi/id/product_uuid',
    nvidiaGpusDir: '/proc/driver/nvidia/gpus',
  });
  if (hostIds) {
    console.log(JSON.stringify(hostIds));
    return 0;
  }

  console.error(
    `host-ids: not found at ${filePath} and host identity files are unavailable`,
  );
  return 1;
}

/** Prints the active host machineId (from MACHINE_ID_FILE or directly from host identity files). */
function machineIdCommand(args: string[], env: NodeJS.ProcessEnv): number {
  const filePath =
    arg(args, '--file') ?? env.MACHINE_ID_FILE ?? '/run/mv-machine/machine-id';
  try {
    const value = readFileSync(filePath, 'utf8').trim();
    if (value) {
      console.log(value);
      return 0;
    }
  } catch {
    // fall through to direct host probe
  }

  const fingerprint = readHostFingerprintFiles({
    machineIdPath: '/etc/machine-id',
    productUuidPath: '/sys/class/dmi/id/product_uuid',
  });
  if (fingerprint) {
    console.log(fingerprint.machineId);
    return 0;
  }

  console.error(
    `machine-id: not found at ${filePath} and host identity files are unavailable`,
  );
  return 1;
}

/** The command line; returns the exit code. Exported for the tests. */
export async function runCli(
  argv: string[],
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const [command, ...rest] = argv;
  switch (command) {
    case 'create-superadmin':
      return createSuperadminCommand(rest, env);
    case 'reset-password':
      return resetPasswordCommand(rest, env);
    case 'demo-seed':
      return demoSeedCommand(env);
    case 'demo-feed':
      return demoFeedCommand(rest, env);
    case 'write-machine-id':
      return writeMachineIdCommand(rest, env);
    case 'machine-id':
      return machineIdCommand(rest, env);
    case 'host-ids':
      return hostIdsCommand(rest, env);
    default:
      console.error(USAGE);
      return 1;
  }
}

if (require.main === module) {
  void runCli(process.argv.slice(2), process.env).then((code) =>
    process.exit(code),
  );
}
