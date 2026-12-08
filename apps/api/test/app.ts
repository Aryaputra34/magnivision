import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INestApplication } from '@nestjs/common';
import { Test, type TestingModuleBuilder } from '@nestjs/testing';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { loadEnv } from '../src/config/env';

/** The default ENGINE_TOKEN of {@link createTestApp}. */
export const TEST_ENGINE_TOKEN = 'test-engine-token-0123456789abcdef-xyz';

/**
 * Builds and initialises the whole API the way main.ts does, against the Testcontainers
 * Postgres (as mv_api) and Redis from the global setup. `env` overrides the defaults; an
 * invalid value rejects, just as the real app refuses to start. Close the app when done.
 */
export async function createTestApp(
  env: Record<string, string> = {},
  configure?: (builder: TestingModuleBuilder) => TestingModuleBuilder,
): Promise<INestApplication<App>> {
  // a fresh models folder per app, removed when the app closes
  const modelsDir =
    env.MODELS_DIR ?? (await mkdtemp(join(tmpdir(), 'mv-models-')));
  const config = loadEnv({
    DATABASE_URL: required('DATABASE_URL'),
    REDIS_URL: required('REDIS_URL'),
    CAMERA_URL_KEY: randomBytes(32).toString('base64'),
    ENGINE_TOKEN: TEST_ENGINE_TOKEN,
    COOKIE_SECURE: 'false',
    SWAGGER: 'off',
    INGEST: 'off',
    JOBS: 'off',
    // supertest connects from the loopback: the app's "proxy" is this machine
    TRUSTED_PROXY_HOST: '127.0.0.1',
    // isolate each test app from any license file on the developer's host
    LICENSE_FILE: join(modelsDir, 'license.lic'),
    ...env,
    MODELS_DIR: modelsDir,
  });
  let builder = Test.createTestingModule({
    imports: [AppModule.forRoot(config)],
  });
  if (configure) {
    builder = configure(builder);
  }
  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication<INestApplication<App>>({
    logger: ['error', 'warn'],
  });
  configureApp(app);
  await app.init();
  if (!env.MODELS_DIR) {
    const close: () => Promise<void> = app.close.bind(
      app,
    ) as () => Promise<void>;
    app.close = async () => {
      await close();
      await rm(modelsDir, { recursive: true, force: true });
    };
  }
  return app;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `${name} is not set: run the e2e tests through jest-e2e.json`,
    );
  }
  return value;
}

/**
 * Makes the app listen on a free port of the loopback and returns its base URL, for code that
 * talks to the API over HTTP (the demo feed, like the engine). Closed with the app.
 */
export async function listenTestApp(
  app: INestApplication<App>,
): Promise<string> {
  await app.listen(0, '127.0.0.1');
  const address = (app.getHttpServer() as Server).address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}
