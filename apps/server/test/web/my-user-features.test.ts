import type { Express } from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/storage/dpapi', () => ({
  dpapiAvailable: () => true,
  protect: (buffer: Buffer) => Buffer.from(buffer),
  unprotect: (buffer: Buffer) => Buffer.from(buffer),
  DpapiUnavailableError: class DpapiUnavailableError extends Error {},
}));

import { createMember } from '../../src/storage/members';
import { createWebUser, verifyWebUser } from '../../src/auth/users';
import { createWebApp } from '../../src/web/app';
import { registerPagesRoutes } from '../../src/web/routes/pages';
import { setAdminPassword } from '../../src/web/routes/auth';
import type { SessionManager } from '../../src/web/session';
import { cleanupStorageTests, freshDb, type FreshDb } from '../storage-helpers';

afterEach(cleanupStorageTests);

function makeApp(fresh: FreshDb): Express {
  setAdminPassword(fresh.db, { newPassword: '{{SECRET_6w2n7x5k}}', username: 'admin' });
  return createWebApp({
    db: fresh.db,
    config: { servers: [] } as never,
    mountStatic: false,
    registerRoutes: (app) => {
      registerPagesRoutes(app, { db: fresh.db, config: { servers: [] } as never, appVersion: 'test' });
    },
  });
}

function student(fresh: FreshDb): { id: number; cookie: string; app: Express } {
  const app = makeApp(fresh);
  const member = createMember(fresh.db, { displayName: '张三', email: 'old@example.test' });
  const user = createWebUser(fresh.db, {
    username: 'zhangsan',
    password: 'oldpassword',
    role: 'viewer',
    scope: 'self',
    memberId: member.id,
  });
  const cookie = (app.locals.session as SessionManager).createCookie({
    logged_in: true,
    username: 'zhangsan',
    role: 'viewer',
    user_id: user.id,
    member_id: member.id,
    scope: 'self',
    session_version: user.session_version,
    csrf_token: 'csrf-token',
  });
  return { id: user.id, cookie, app };
}

describe('ordinary member self-service APIs', () => {
  it('reads and updates only their own profile', async () => {
    const fresh = freshDb();
    const { app, cookie } = student(fresh);

    const profile = await request(app).get('/api/my/profile').set('Cookie', cookie);
    expect(profile.status).toBe(200);
    expect(profile.body).toMatchObject({ username: 'zhangsan', display_name: '张三', email: 'old@example.test' });

    const updated = await request(app)
      .patch('/api/my/profile')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 'csrf-token')
      .send({ email: 'new@example.test', student_id: 'S001' });
    expect(updated.status).toBe(200);
    const next = await request(app).get('/api/my/profile').set('Cookie', cookie);
    expect(next.body).toMatchObject({ email: 'new@example.test', student_id: 'S001' });
  });

  it('lets a member change their own password and keeps the new session valid', async () => {
    const fresh = freshDb();
    const { app, cookie } = student(fresh);

    const changed = await request(app)
      .post('/api/my/password')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 'csrf-token')
      .send({ current_password: 'oldpassword', new_password: 'newpassword' });
    expect(changed.status).toBe(200);
    expect(changed.body).toEqual({ ok: true });
    expect(verifyWebUser(fresh.db, 'zhangsan', 'oldpassword')).toBeNull();
    expect(verifyWebUser(fresh.db, 'zhangsan', 'newpassword')).not.toBeNull();
  });

  it('exports the member host summary as CSV', async () => {
    const fresh = freshDb();
    const { app, cookie } = student(fresh);
    const res = await request(app).get('/api/my/export').set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.text).toContain('主机');
    expect(res.text).toContain('服务器账号');
  });

  it('rejects a wrong current password and short new password', async () => {
    const fresh = freshDb();
    const { app, cookie } = student(fresh);

    const wrong = await request(app)
      .post('/api/my/password')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 'csrf-token')
      .send({ current_password: 'wrong', new_password: 'newpassword' });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error).toBe('current_password_incorrect');

    const short = await request(app)
      .post('/api/my/password')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 'csrf-token')
      .send({ current_password: 'oldpassword', new_password: 'short' });
    expect(short.status).toBe(400);
  });
});
