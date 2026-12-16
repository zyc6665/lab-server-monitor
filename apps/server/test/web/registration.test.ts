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
import { createMember } from '../../src/storage/members';
import type { SessionManager } from '../../src/web/session';
import { cleanupStorageTests, freshDb, type FreshDb } from '../storage-helpers';

afterEach(cleanupStorageTests);

const GOOD_CODE = 'invite-code-0123456';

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

async function enableRegistration(app: Express, code = GOOD_CODE): Promise<void> {
  const res = await request(app)
    .put('/api/settings/registration')
    .set('Cookie', adminCookie(app))
    .set('X-CSRF-Token', 't')
    .send({ enabled: true, code });
  expect(res.status).toBe(200);
}

describe('invite-code registration', () => {
  it('is disabled until an admin enables it with a strong code', async () => {
    const fresh = freshDb();
    const app = buildApp(fresh);

    const before = await request(app).get('/api/registration/status');
    expect(before.status).toBe(200);
    expect(before.body).toEqual({ enabled: false });

    const registerWhileClosed = await request(app)
      .post('/api/registration')
      .send({ code: 'any', username: 'stu', password: 'longenough', display_name: '学生' });
    expect(registerWhileClosed.status).toBe(403);

    // A weak/short invite code is rejected when enabling.
    const weak = await request(app)
      .put('/api/settings/registration')
      .set('Cookie', adminCookie(app))
      .set('X-CSRF-Token', 't')
      .send({ enabled: true, code: 'short' });
    expect(weak.status).toBe(400);

    await enableRegistration(app);
    const after = await request(app).get('/api/registration/status');
    expect(after.body).toEqual({ enabled: true });
  });

  it('requires the invite code and creates a self-scoped viewer account', async () => {
    const fresh = freshDb();
    const app = buildApp(fresh);
    await enableRegistration(app);

    const wrong = await request(app)
      .post('/api/registration')
      .send({ code: 'nope-nope-nope', username: 'stu1', password: 'longenough', display_name: '学生一' });
    expect(wrong.status).toBe(401);

    const ok = await request(app)
      .post('/api/registration')
      .send({ code: GOOD_CODE, username: 'stu1', password: 'longenough', display_name: '学生一', email: 'stu1@example.com' });
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ ok: true, username: 'stu1' });

    const user = findWebUser(fresh.db, 'stu1');
    expect(user).toMatchObject({ role: 'viewer', scope: 'self' });
    expect(user?.member_id).toBeGreaterThan(0);

    // Duplicate/invalid username collapses to a generic response (no enumeration).
    const duplicate = await request(app)
      .post('/api/registration')
      .send({ code: GOOD_CODE, username: 'stu1', password: 'longenough', display_name: '重复' });
    expect(duplicate.status).toBe(400);
    expect(duplicate.body.error).toBe('invalid_registration');

    const weakPw = await request(app)
      .post('/api/registration')
      .send({ code: GOOD_CODE, username: 'stu2', password: 'x', display_name: '弱密码' });
    expect(weakPw.status).toBe(400);
  });

  it('does NOT auto-link a self-registered login name to an existing server account', async () => {
    const fresh = freshDb();
    const app = buildApp(fresh);
    // A real but unconfirmed Linux account on a monitored host.
    fresh.db
      .prepare('INSERT INTO host_user_snapshot (host_name, username, uid, gid, shell, collected_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('gpu01', 'victim', 2000, 2000, '/bin/bash', new Date().toISOString());
    await enableRegistration(app);

    // Attacker registers using the victim's Linux account name as their login.
    const res = await request(app)
      .post('/api/registration')
      .send({ code: GOOD_CODE, username: 'victim', password: 'longenough', display_name: '冒充者' });
    expect(res.status).toBe(201);

    const link = fresh.db
      .prepare('SELECT status, member_id FROM server_account_links WHERE host_name = ? AND username = ?')
      .get('gpu01', 'victim') as { status: string; member_id: number | null } | undefined;
    // The victim's account must remain unlinked, never auto-bound to the new member.
    expect(link?.status).toBe('unmatched');
    expect(link?.member_id ?? null).toBeNull();
  });

  it('rejects registering with an email/student id already used by a member', async () => {
    const fresh = freshDb();
    const app = buildApp(fresh);
    createMember(fresh.db, { displayName: '原有成员', email: 'taken@example.com' });
    await enableRegistration(app);

    const res = await request(app)
      .post('/api/registration')
      .send({ code: GOOD_CODE, username: 'newbie', password: 'longenough', display_name: '新人', email: 'taken@example.com' });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('identity_in_use');
  });
});
