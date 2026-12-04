import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { RedisContainer } from '@testcontainers/redis';
import { Client } from 'pg';
import type { StartedTestContainer } from 'testcontainers';

// Pinned once for the whole repo: keep in step with deploy/docker-compose.yml and engine.yml.
const POSTGRES_IMAGE = 'postgres:17.11-alpine';
const REDIS_IMAGE = 'redis:7.4.11-alpine';
const API_ROOT = path.resolve(__dirname, '..', '..');

export type E2eGlobals = typeof globalThis & {
  __mvE2eContainers?: StartedTestContainer[];
};

/**
 * Starts Postgres and Redis, migrates as mv_owner, gives mv_api a login, then points
 * DATABASE_URL (mv_api), DATABASE_MIGRATE_URL (mv_owner) and REDIS_URL at them.
 */
export default async function globalSetup(): Promise<void> {
  const [postgres, redis] = await Promise.all([
    new PostgreSqlContainer(POSTGRES_IMAGE)
      .withUsername('mv_owner')
      .withPassword('mv_owner')
      .withDatabase('magnivision')
      .start(),
    new RedisContainer(REDIS_IMAGE).start(),
  ]);
  (globalThis as E2eGlobals).__mvE2eContainers = [postgres, redis];

  const ownerUrl = postgres.getConnectionUri();
  await migrate(ownerUrl);
  await enableApiLogin(ownerUrl);

  const apiUrl = new URL(ownerUrl);
  apiUrl.username = 'mv_api';
  apiUrl.password = 'mv_api';
  process.env.DATABASE_MIGRATE_URL = ownerUrl;
  process.env.DATABASE_URL = apiUrl.toString();
  process.env.REDIS_URL = redis.getConnectionUrl();
}

async function migrate(ownerUrl: string): Promise<void> {
  const prismaCli = require.resolve('prisma/build/index.js');
  try {
    await promisify(execFile)(
      process.execPath,
      [prismaCli, 'migrate', 'deploy'],
      {
        cwd: API_ROOT,
        env: {
          ...process.env,
          DATABASE_MIGRATE_URL: ownerUrl,
          PRISMA_HIDE_UPDATE_MESSAGE: '1',
        },
      },
    );
  } catch (err) {
    const { stdout, stderr } = err as { stdout?: string; stderr?: string };
    throw new Error(`prisma migrate deploy failed:\n${stdout}\n${stderr}`);
  }
}

// The baseline migration creates mv_api NOLOGIN and grants its rights; tests need it to log in.
async function enableApiLogin(ownerUrl: string): Promise<void> {
  const client = new Client({ connectionString: ownerUrl });
  await client.connect();
  try {
    await client.query(`DO $$
      BEGIN
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'mv_api') THEN
          CREATE ROLE mv_api;
        END IF;
      END $$`);
    await client.query(`ALTER ROLE mv_api LOGIN PASSWORD 'mv_api'`);
  } finally {
    await client.end();
  }
}
