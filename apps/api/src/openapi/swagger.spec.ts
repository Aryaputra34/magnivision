import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type { OpenAPIObject } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import { AppModule } from '../app.module';
import { configureRoutes } from '../bootstrap';
import { loadEnv } from '../config/env';
import {
  createIntegrationOpenApiDocument,
  createOpenApiDocument,
} from './swagger';

type Operation = {
  operationId?: string;
  responses: Record<string, { content?: Record<string, { schema?: unknown }> }>;
};
const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

describe('OpenAPI document', () => {
  let app: INestApplication;
  let doc: OpenAPIObject;
  let integrationDoc: OpenAPIObject;
  let operations: { path: string; method: string; op: Operation }[];

  // Like the openapi script: the whole app, never initialised, so no Postgres or Redis is needed.
  beforeAll(async () => {
    const env = loadEnv({
      DATABASE_URL: 'postgresql://mv_api:x@127.0.0.1:1/magnivision',
      REDIS_URL: 'redis://127.0.0.1:1',
      CAMERA_URL_KEY: randomBytes(32).toString('base64'),
      ENGINE_TOKEN: 'swagger-spec-engine-token-0123456789abcdef',
      INGEST: 'off',
      JOBS: 'off',
    });
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule.forRoot(env)],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    configureRoutes(app);
    doc = createOpenApiDocument(app);
    integrationDoc = createIntegrationOpenApiDocument(app);
    operations = Object.entries(doc.paths).flatMap(([path, item]) =>
      Object.entries(item)
        .filter(([method]) => METHODS.includes(method))
        .map(([method, op]) => ({ path, method, op: op as Operation })),
    );
  });

  afterAll(async () => {
    await app.close();
  });

  it('every operation has an operationId matching ^[a-z][A-Za-z]+$, all unique, e.g. camerasList and authMe', () => {
    const ids = operations.map(({ op }) => op.operationId ?? '');
    expect(ids.filter((id) => !/^[a-z][A-Za-z]+$/.test(id))).toEqual([]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(expect.arrayContaining(['camerasList', 'authMe']));
  });

  it('every operation except 204 and file responses has a 2xx application/json schema', () => {
    const missing = operations
      .filter(({ op }) => {
        const ok = Object.entries(op.responses).filter(([status]) =>
          status.startsWith('2'),
        );
        if (ok.length === 0) return true;
        return ok.some(([status, res]) => {
          if (status === '204') return false;
          const types = Object.keys(res.content ?? {});
          if (types.some((t) => t !== 'application/json')) return false;
          return !res.content?.['application/json']?.schema;
        });
      })
      .map(({ method, path }) => `${method.toUpperCase()} ${path}`);
    expect(missing).toEqual([]);
  });

  it('uses APP_NAME for the OpenAPI title (default MagniVision API)', () => {
    expect(doc.info.title).toBe('MagniVision API');
    expect(integrationDoc.info.title).toBe('MagniVision Integration API');
  });

  it('no path starts with /internal', () => {
    expect(
      Object.keys(doc.paths).filter((p) => p.startsWith('/internal')),
    ).toEqual([]);
  });

  it('integration OpenAPI includes only Integration endpoints and prunes unrelated schemas', () => {
    const integrationOps = Object.entries(integrationDoc.paths).flatMap(
      ([path, item]) =>
        Object.keys(item)
          .filter((m) => METHODS.includes(m))
          .map((m) => `${m.toUpperCase()} ${path}`),
    );

    expect(integrationOps).toEqual(
      expect.arrayContaining([
        'GET /api/v1/cameras',
        'GET /api/v1/cameras/{id}',
        'GET /api/v1/camera-status',
        'GET /api/v1/cameras/{id}/status',
        'GET /api/v1/usecases',
        'GET /api/v1/events',
        'GET /api/v1/intervals',
        'GET /api/v1/reports/events/stats',
        'GET /api/v1/reports/intervals/stats',
        'GET /api/v1/reports/metrics/series',
        'GET /api/v1/webhooks',
        'POST /api/v1/webhooks',
        'GET /api/v1/webhooks/{id}',
        'PATCH /api/v1/webhooks/{id}',
        'DELETE /api/v1/webhooks/{id}',
        'POST /api/v1/webhooks/{id}/rotate-secret',
        'POST /api/v1/webhooks/{id}/test',
        'GET /api/v1/webhooks/{id}/deliveries',
      ]),
    );

    expect(integrationOps).not.toContain('POST /api/v1/cameras');
    expect(integrationOps).not.toContain('GET /api/v1/users');
    expect(integrationOps).not.toContain('POST /api/v1/api-tokens');
    expect(integrationOps).not.toContain('GET /api/v1/cameras/{id}/frame');

    const schemaNames = Object.keys(integrationDoc.components?.schemas ?? {});
    expect(schemaNames).toContain('ApiErrorBody');
    expect(schemaNames).toContain('WebhookEndpointDto');
    expect(schemaNames).not.toContain('CreateUserDto');
    expect(schemaNames).not.toContain('CreatedApiTokenDto');
  });
});
