import type { Express } from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/storage/dpapi', () => ({
  dpapiAvailable: () => true,
  protect: (buffer: Buffer) => Buffer.from(buffer),
  unprotect: (buffer: Buffer) => Buffer.from(buffer),
  DpapiUnavailableError: class DpapiUnavailableError extends Error {},
}));

import { createApiToken } from '../../src/storage/api-tokens';
import { createWebApp } from '../../src/web/app';
import { registerAccessRoutes } from '../../src/web/routes/access';
import { setAdminPassword } from '../../src/web/routes/auth';
import { roleOf } from '../../src/web/middleware/authorize';
import type { SessionManager } from '../../src/web/session';
import { cleanupStorageTests, freshDb, type FreshDb } from '../storage-helpers';

afterEach(cleanupStorageTests);

function makeApp(fresh: FreshDb): Express {
  setAdminPassword(fresh.db, { newPassword: 'correcthorse', username: 'admin' });
  return createWebApp({
    db: fresh.db,
    config: {} as never,
    mountStatic: false,
    registerRoutes: (app) => {
      registerAccessRoutes(app, { db: fresh.db, appVersion: 'test' });
      app.get('/api/whoami', (req, res) => {
        res.json({ role: roleOf(fresh.db, req), token: req.apiToken?.name ?? null });
      });
    },
  });
}

function adminCookie(app: Express): string {
  return (app.locals.session as SessionManager).createCookie({
    logged_in: true,
    username: 'admin',
    role: 'admin',
    csrf_token: 'csrf-token',
  });
}

describe('read-only API tokens', () => {
  it('authenticates a bearer token without a session cookie', async () => {
    const fresh = freshDb();
    const app = makeApp(fresh);
    const created = createApiToken(fresh.db, { name: 'grafana', role: 'operator' });

    const res = await request(app)
      .get('/api/whoami')
      .set('Authorization', `Bearer ${created.token}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ role: 'operator', token: 'grafana' });
  });

  it('rejects missing, invalid and unsafe token requests', async () => {
    const fresh = freshDb();
    const app = makeApp(fresh);
    const created = createApiToken(fresh.db, { name: 'read', role: 'viewer', scope: 'all' });

    expect((await request(app).get('/api/whoami')).status).toBe(401);
    expect((await request(app).get('/api/whoami').set('Authorization', 'Bearer bad')).status).toBe(401);
    const write = await request(app)
      .post('/api/whoami')
      .set('Authorization', `Bearer ${created.token}`);
    expect(write.status).toBe(403);
    expect(write.body.error).toBe('read_only_token');
  });

  it('lets an admin session create and revoke tokens', async () => {
    const fresh = freshDb();
    const app = makeApp(fresh);
    const cookie = adminCookie(app);

    const created = await request(app)
      .post('/api/access/tokens')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 'csrf-token')
      .send({ name: 'ci-reader', role: 'operator' });
    expect(created.status).toBe(201);
    expect(created.body.token).toMatch(/^smk_/);
    expect(created.body.record).toMatchObject({ name: 'ci-reader', role: 'operator' });

    const list = await request(app).get('/api/access/tokens').set('Cookie', cookie);
    expect(list.body.tokens).toHaveLength(1);
    expect(list.body.tokens[0].token).toBeUndefined();

    const removed = await request(app)
      .delete(`/api/access/tokens/${created.body.record.id}`)
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 'csrf-token');
    expect(removed.status).toBe(200);
    expect(removed.body).toEqual({ ok: true });
  });
});
