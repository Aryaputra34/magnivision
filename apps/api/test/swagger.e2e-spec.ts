import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { createTestApp } from './app';
import { asRole } from './helpers/auth';
import { flushRedis, resetDb } from './setup/db';

describe('Swagger & Integration OpenAPI modes', () => {
  const apps: INestApplication<App>[] = [];
  const start = async (SWAGGER: string) => {
    const app = await createTestApp({ SWAGGER });
    apps.push(app);
    return app;
  };

  beforeEach(async () => {
    await resetDb();
    await flushRedis();
  });

  afterEach(async () => {
    for (const app of apps.splice(0)) await app.close();
  });

  const docs = (app: INestApplication<App>) =>
    request(app.getHttpServer()).get('/api/docs-json');
  const integrationDocs = (app: INestApplication<App>) =>
    request(app.getHttpServer()).get('/api/integration-docs-json');

  it('SWAGGER=off → GET /api/docs-json and /api/integration-docs-json return 404', async () => {
    const app = await start('off');
    await docs(app).expect(404);
    await integrationDocs(app).expect(404);
  });

  it('SWAGGER=superadmin → /api/docs requires SUPERADMIN; /api/integration-docs allows MANAGER+ and hides from USER/anon', async () => {
    const app = await start('superadmin');
    await docs(app).expect(404);
    await integrationDocs(app).expect(404);

    const user = await asRole(app, 'USER');
    await docs(app).set('Cookie', user.cookie).expect(404);
    await integrationDocs(app).set('Cookie', user.cookie).expect(404);

    const manager = await asRole(app, 'MANAGER');
    await docs(app).set('Cookie', manager.cookie).expect(404);
    const managerInt = await integrationDocs(app)
      .set('Cookie', manager.cookie)
      .expect(200);
    expect(managerInt.body).toMatchObject({
      openapi: expect.any(String) as string,
      info: { title: 'MagniVision Integration API' },
    });
    expect(
      Object.keys(
        (managerInt.body as { paths: Record<string, unknown> }).paths,
      ),
    ).not.toContain('/api/v1/users');

    await request(app.getHttpServer())
      .get('/api/integration-docs')
      .set('Cookie', manager.cookie)
      .expect(200);

    const admin = await asRole(app, 'SUPERADMIN');
    const res = await docs(app).set('Cookie', admin.cookie).expect(200);
    expect(res.body).toMatchObject({ openapi: expect.any(String) as string });
    await integrationDocs(app).set('Cookie', admin.cookie).expect(200);

    const createdManagerToken = await request(app.getHttpServer())
      .post('/api/v1/api-tokens')
      .set('Cookie', admin.cookie)
      .send({ name: 'integrator-mgr', role: 'MANAGER' })
      .expect(201);
    const mgrToken = (createdManagerToken.body as { token: string }).token;
    await integrationDocs(app)
      .set('Authorization', `Bearer ${mgrToken}`)
      .expect(200);
    await docs(app).set('Authorization', `Bearer ${mgrToken}`).expect(404);

    const createdUserToken = await request(app.getHttpServer())
      .post('/api/v1/api-tokens')
      .set('Cookie', admin.cookie)
      .send({ name: 'readonly-user', role: 'USER' })
      .expect(201);
    const userToken = (createdUserToken.body as { token: string }).token;
    await integrationDocs(app)
      .set('Authorization', `Bearer ${userToken}`)
      .expect(404);

    // USER API token acts as a read-only integration token
    await request(app.getHttpServer())
      .get('/api/v1/cameras')
      .set('Authorization', `Bearer ${userToken}`)
      .expect(200);
    await request(app.getHttpServer())
      .get('/api/v1/camera-status')
      .set('Authorization', `Bearer ${userToken}`)
      .expect(200);
    await request(app.getHttpServer())
      .get('/api/v1/usecases')
      .set('Authorization', `Bearer ${userToken}`)
      .expect(200);
    await request(app.getHttpServer())
      .get('/api/v1/events?from=2026-01-01T00:00:00Z&to=2026-01-02T00:00:00Z')
      .set('Authorization', `Bearer ${userToken}`)
      .expect(200);
    await request(app.getHttpServer())
      .get('/api/v1/webhooks')
      .set('Authorization', `Bearer ${userToken}`)
      .expect(403);

    const createdAdminToken = await request(app.getHttpServer())
      .post('/api/v1/api-tokens')
      .set('Cookie', admin.cookie)
      .send({ name: 'docs', role: 'SUPERADMIN' })
      .expect(201);
    const adminToken = (createdAdminToken.body as { token: string }).token;
    await docs(app).set('Authorization', `Bearer ${adminToken}`).expect(200);
    await docs(app).set('Authorization', 'Bearer zv_wrong').expect(404);
    await integrationDocs(app)
      .set('Authorization', 'Bearer zv_wrong')
      .expect(404);

    // the UI page is guarded the same way
    await request(app.getHttpServer()).get('/api/docs').expect(404);
    await request(app.getHttpServer())
      .get('/api/docs')
      .set('Cookie', admin.cookie)
      .expect(200);
  });

  it('SWAGGER=public → 200 anonymous for both docs', async () => {
    const app = await start('public');
    await docs(app).expect(200);
    await integrationDocs(app).expect(200);
  });
});
