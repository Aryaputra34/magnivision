import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { createTestApp } from './app';
import { asRole } from './helpers/auth';
import { validSettings } from './helpers/settings';
import { flushRedis, ownerQuery, resetDb } from './setup/db';

describe('personal event bookmarks (P2C)', () => {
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

  async function seedCamera(cookie: string, id: string) {
    await http()
      .post('/api/v1/cameras')
      .set('Cookie', cookie)
      .send({
        id,
        name: `Camera ${id}`,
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
  }

  async function seedEvent(id: string, cameraId: string, time: string) {
    await ownerQuery(
      `INSERT INTO "Event" ("id", "time", "cameraId", "useCase", "type", "severity", "schemaVersion", "data")
       VALUES ($1, $2::timestamptz, $3, 'cashier_presence', 'cashier_unattended', 'warning', 1, '{"durationSec":10}')`,
      id,
      time,
      cameraId,
    );
  }

  it('supports per-user isolated bookmarks, notes, pagination, ?bookmarked=true, RBAC enforcement, and token rejection', async () => {
    const { cookie: saCookie } = await asRole(app, 'SUPERADMIN');
    const { cookie: mgrCookie } = await asRole(app, 'MANAGER');
    const { cookie: userACookie, user: userA } = await asRole(app, 'USER');
    const { cookie: userBCookie } = await asRole(app, 'USER');

    await seedCamera(saCookie, 'cam_a');
    await seedCamera(saCookie, 'cam_b');
    await seedEvent('evt_1', 'cam_a', '2026-12-09T01:00:00.000Z');
    await seedEvent('evt_2', 'cam_a', '2026-12-09T02:00:00.000Z');
    await seedEvent('evt_3', 'cam_b', '2026-12-09T03:00:00.000Z');

    // User A bookmarks evt_1 (with note), evt_2 (no note), evt_3 (with note)
    const bm1 = (
      await http()
        .put('/api/v1/events/evt_1/bookmark')
        .set('Cookie', userACookie)
        .send({ note: 'Cek ulang nanti sore' })
        .expect(200)
    ).body as { eventId: string; note: string | null };
    expect(bm1).toMatchObject({
      eventId: 'evt_1',
      note: 'Cek ulang nanti sore',
    });

    // Idempotent PUT without note preserves existing note
    const bm1Again = (
      await http()
        .put('/api/v1/events/evt_1/bookmark')
        .set('Cookie', userACookie)
        .send({})
        .expect(200)
    ).body as { note: string | null };
    expect(bm1Again.note).toBe('Cek ulang nanti sore');

    // Update note & bookmark evt_2 and evt_3
    await http()
      .put('/api/v1/events/evt_2/bookmark')
      .set('Cookie', userACookie)
      .send({})
      .expect(200);
    await http()
      .put('/api/v1/events/evt_3/bookmark')
      .set('Cookie', userACookie)
      .send({ note: 'Cam B incident' })
      .expect(200);

    // User A sees bookmarked=true & bookmarkNote on GET /events; User B sees bookmarked=false
    const from = '2026-12-09T00:00:00Z';
    const to = '2026-12-10T00:00:00Z';
    const evA = (
      await http()
        .get('/api/v1/events')
        .query({ from, to })
        .set('Cookie', userACookie)
        .expect(200)
    ).body as {
      rows: { id: string; bookmarked: boolean; bookmarkNote: string | null }[];
    };
    expect(
      evA.rows.map((r) => ({
        id: r.id,
        bookmarked: r.bookmarked,
        note: r.bookmarkNote,
      })),
    ).toEqual([
      { id: 'evt_3', bookmarked: true, note: 'Cam B incident' },
      { id: 'evt_2', bookmarked: true, note: null },
      { id: 'evt_1', bookmarked: true, note: 'Cek ulang nanti sore' },
    ]);

    const evB = (
      await http()
        .get('/api/v1/events')
        .query({ from, to, bookmarked: 'true' })
        .set('Cookie', userBCookie)
        .expect(200)
    ).body as { rows: unknown[] };
    expect(evB.rows).toEqual([]);

    // Separate from Evidence table
    const evidenceCount = await ownerQuery(
      'SELECT count(*)::int AS c FROM "Evidence"',
    );
    expect((evidenceCount[0] as { c: number }).c).toBe(0);

    // Cursor pagination on GET /bookmarks (limit=2)
    const p1 = (
      await http()
        .get('/api/v1/bookmarks')
        .query({ limit: 2 })
        .set('Cookie', userACookie)
        .expect(200)
    ).body as {
      rows: { event: { id: string }; note: string | null }[];
      nextCursor: string | null;
    };
    expect(p1.rows).toHaveLength(2);
    expect(p1.nextCursor).not.toBeNull();

    const p2 = (
      await http()
        .get('/api/v1/bookmarks')
        .query({ limit: 2, cursor: p1.nextCursor! })
        .set('Cookie', userACookie)
        .expect(200)
    ).body as {
      rows: { event: { id: string } }[];
      nextCursor: string | null;
    };
    expect(p2.rows).toHaveLength(1);
    expect(p2.nextCursor).toBeNull();

    // Revoking cam_b from User A hides evt_3 from /bookmarks and rejects PUT/DELETE with 404
    await http()
      .put(`/api/v1/users/${userA.id}/camera-access`)
      .set('Cookie', mgrCookie)
      .send({ allCamerasAccess: false, cameraIds: ['cam_a'], groupIds: [] })
      .expect(200);

    const bmAfterRevoke = (
      await http()
        .get('/api/v1/bookmarks')
        .set('Cookie', userACookie)
        .expect(200)
    ).body as { rows: { event: { id: string } }[] };
    expect(bmAfterRevoke.rows.map((r) => r.event.id).sort()).toEqual([
      'evt_1',
      'evt_2',
    ]);

    await http()
      .put('/api/v1/events/evt_3/bookmark')
      .set('Cookie', userACookie)
      .send({ note: 'nope' })
      .expect(404);
    await http()
      .delete('/api/v1/events/evt_3/bookmark')
      .set('Cookie', userACookie)
      .expect(404);

    // Delete evt_2 bookmark (idempotent)
    await http()
      .delete('/api/v1/events/evt_2/bookmark')
      .set('Cookie', userACookie)
      .expect(204);
    await http()
      .delete('/api/v1/events/evt_2/bookmark')
      .set('Cookie', userACookie)
      .expect(204);

    const onlyBookmarked = (
      await http()
        .get('/api/v1/events')
        .query({ from, to, bookmarked: 'true' })
        .set('Cookie', userACookie)
        .expect(200)
    ).body as { rows: { id: string }[] };
    expect(onlyBookmarked.rows.map((r) => r.id)).toEqual(['evt_1']);

    // API token cannot manage bookmarks (403), and GET /events?bookmarked=true returns []
    const tok = (
      await http()
        .post('/api/v1/api-tokens')
        .set('Cookie', mgrCookie)
        .send({ name: 'pos', role: 'USER' })
        .expect(201)
    ).body as { token: string };

    await http()
      .put('/api/v1/events/evt_1/bookmark')
      .set('Authorization', `Bearer ${tok.token}`)
      .send({ note: 'x' })
      .expect(403);
    await http()
      .delete('/api/v1/events/evt_1/bookmark')
      .set('Authorization', `Bearer ${tok.token}`)
      .expect(403);
    await http()
      .get('/api/v1/bookmarks')
      .set('Authorization', `Bearer ${tok.token}`)
      .expect(403);

    const tokEvents = (
      await http()
        .get('/api/v1/events')
        .query({ from, to, bookmarked: 'true' })
        .set('Authorization', `Bearer ${tok.token}`)
        .expect(200)
    ).body as { rows: unknown[] };
    expect(tokEvents.rows).toEqual([]);
  });
});
