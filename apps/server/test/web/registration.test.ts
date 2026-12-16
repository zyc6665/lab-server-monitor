import type { Express } from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/storage/dpapi', () => ({
  dpapiAvailable: () => true,
  protect: (buffer: Buffer) => Buffer.from(buffer),
  unprotect: (buffer: Buffer) => Buffer.from(buffer),
  DpapiUnavailableError: class DpapiUnavailableError extends Error {},
}));

import { createWebApp } from '../../src/web/app';
import { setAdminPassword } from '../../src/web/routes/auth';
import { registerRegistrationRoutes } from '../../src/web/routes/registration';
import { findWebUser } from '../../src/auth/users';
import type { SessionManager } from '../../src/web/session';
import { cleanupStorageTests, freshDb, type FreshDb } from '../storage-helpers';

afterEach(cleanupStorageTests);

function buildApp(fresh: FreshDb): Express {
  setAdminPassword(fresh.db, { newPassword: 'adminpass1', username: 'admin' });
  return createWebApp({
    db: fresh.db,
    config: { servers: [] } as never,
    mountStatic: false,
    registerRoutes: (instance) => {
      registerRegistrationRoutes(instance, { db: fresh.db });
    },
  });
}

function adminCookie(app: Express): string {
  return (app.locals.session as SessionManager).createCookie({
    logged_in: true,
    username: 'admin',
    role: 'admin',
    csrf_token: 't',
  });
}

describe('invite-code registration', () => {
  it('is disabled until an admin enables it with a code', async () => {
    const fresh = freshDb();
    const app = buildApp(fresh);

    const before = await request(app).get('/api/registration/status');
    expect(before.status).toBe(200);
    expect(before.body).toEqual({ enabled: false });

    const registerWhileClosed = await request(app)
      .post('/api/registration')
      .send({ code: 'any', username: 'stu', password: 'longenough', display_name: '学生' });
    expect(registerWhileClosed.status).toBe(403);

    const enable = await request(app)
      .put('/api/settings/registration')
      .set('Cookie', adminCookie(app))
      .set('X-CSRF-Token', 't')
      .send({ enabled: true, code: 'letmein' });
    expect(enable.status).toBe(200);

    const after = await request(app).get('/api/registration/status');
    expect(after.body).toEqual({ enabled: true });
  });

  it('requires the invite code and creates a self-scoped viewer account', async () => {
    const fresh = freshDb();
    const app = buildApp(fresh);
    await request(app)
      .put('/api/settings/registration')
      .set('Cookie', adminCookie(app))
      .set('X-CSRF-Token', 't')
      .send({ enabled: true, code: 'letmein' });

    const wrong = await request(app)
      .post('/api/registration')
      .send({ code: 'nope', username: 'stu1', password: 'longenough', display_name: '学生一' });
    expect(wrong.status).toBe(401);

    const ok = await request(app)
      .post('/api/registration')
      .send({ code: 'letmein', username: 'stu1', password: 'longenough', display_name: '学生一', email: 'stu1@example.com' });
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ ok: true, username: 'stu1' });

    const user = findWebUser(fresh.db, 'stu1');
    expect(user).toMatchObject({ role: 'viewer', scope: 'self' });
    expect(user?.member_id).toBeGreaterThan(0);

    const duplicate = await request(app)
      .post('/api/registration')
      .send({ code: 'letmein', username: 'stu1', password: 'longenough', display_name: '重复' });
    expect(duplicate.status).toBe(409);

    const weak = await request(app)
      .post('/api/registration')
      .send({ code: 'letmein', username: 'stu2', password: 'x', display_name: '弱密码' });
    expect(weak.status).toBe(400);
  });
});
