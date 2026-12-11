import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/storage/dpapi', () => ({
  dpapiAvailable: () => true,
  protect: (buffer: Buffer) => Buffer.from(buffer),
  unprotect: (buffer: Buffer) => Buffer.from(buffer),
  DpapiUnavailableError: class DpapiUnavailableError extends Error {},
}));

import { listWebUsers } from '../../src/auth/users';
import type { AppConfig } from '../../src/config/config';
import { createWebApp } from '../../src/web/app';
import { registerAccessRoutes } from '../../src/web/routes/access';
import { setAdminPassword } from '../../src/web/routes/auth';
import type { SessionManager } from '../../src/web/session';
import { cleanupStorageTests, freshDb } from '../storage-helpers';

afterEach(cleanupStorageTests);

function build(role: 'admin' | 'operator' | 'viewer' = 'admin') {
  const { db } = freshDb();
  setAdminPassword(db, { current: null, newPassword: 'correcthorse', username: 'admin' });
  const config = { appVersion: 'test' } as AppConfig;
  const app = createWebApp({
    db,
    config,
    mountStatic: false,
    registerRoutes: (instance) => registerAccessRoutes(instance, { db, appVersion: 'test' }),
  });
  const cookie = (app.locals.session as SessionManager).createCookie({
    logged_in: true,
    username: 'admin',
    role,
    csrf_token: 't',
  });
  return { db, app, cookie };
}

describe('access management', () => {
  it('renders the page with the sidebar entry', async () => {
    const { app, cookie } = build();
    const res = await request(app).get('/access').set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.text).toContain('用户与权限');
    expect(res.text).toContain('pages/access.js');
  });

  it('creates, updates and deletes accounts without leaking hashes', async () => {
    const { db, app, cookie } = build();
    const created = await request(app)
      .post('/api/access/users')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ username: 'ops', password: 'correcthorse', role: 'operator' });
    expect(created.status).toBe(201);
    expect(created.body.user).toMatchObject({ username: 'ops', role: 'operator', disabled: 0 });
    expect(JSON.stringify(created.body)).not.toContain('hash');
    const id = created.body.user.id;

    const patched = await request(app)
      .patch(`/api/access/users/${id}`)
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ role: 'viewer', password: 'password456' });
    expect(patched.status).toBe(200);
    expect(patched.body.user.role).toBe('viewer');

    const removed = await request(app)
      .delete(`/api/access/users/${id}`)
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't');
    expect(removed.status).toBe(200);
    expect(listWebUsers(db).map((user) => user.username)).toEqual(['admin']);
  });

  it('protects the last admin and validates input', async () => {
    const { db, app, cookie } = build();
    const admin = listWebUsers(db)[0];
    const demote = await request(app)
      .patch(`/api/access/users/${admin.id}`)
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ role: 'viewer' });
    expect(demote.status).toBe(409);
    expect(demote.body.error).toBe('last_admin');

    const duplicate = await request(app)
      .post('/api/access/users')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ username: 'admin', password: 'correcthorse', role: 'viewer' });
    expect(duplicate.status).toBe(400);

    const short = await request(app)
      .post('/api/access/users')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ username: 'x', password: 'short', role: 'viewer' });
    expect(short.status).toBe(400);
  });

  it('denies account management to non-admins', async () => {
    const { app, cookie } = build('operator');
    const res = await request(app)
      .post('/api/access/users')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ username: 'x', password: 'correcthorse', role: 'viewer' });
    expect(res.status).toBe(403);
    expect(res.body.required).toBe('admin');
  });
});

describe('member management', () => {
  it('creates a platform account and its member in one request', async () => {
    const { db, app, cookie } = build();
    const res = await request(app)
      .post('/api/access/users')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({
        username: 'zhangsan',
        password: 'correcthorse',
        role: 'viewer',
        display_name: '张三',
      });
    expect(res.status).toBe(201);
    expect(res.body.user).toMatchObject({ member_id: expect.any(Number), scope: 'self' });
    const members = await request(app).get('/api/access/members').set('Cookie', cookie);
    expect(members.status).toBe(200);
    expect(members.body.members).toEqual([
      expect.objectContaining({ display_name: '张三', login_username: 'zhangsan', account_count: 0 }),
    ]);
  });

  it('links a server account to a member and unlinks it', async () => {
    const { db, app, cookie } = build();
    const member = await request(app)
      .post('/api/access/members')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ display_name: '李四' });
    expect(member.status).toBe(201);
    const linked = await request(app)
      .post('/api/access/links')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ host_name: 'gpu01', username: 'lisi', member_id: member.body.member.id });
    expect(linked.status).toBe(200);
    expect(linked.body.link).toMatchObject({ status: 'confirmed', source: 'manual', member_id: member.body.member.id });

    const unlinked = await request(app)
      .post('/api/access/links/unlink')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ host_name: 'gpu01', username: 'lisi' });
    expect(unlinked.status).toBe(200);
    const links = await request(app).get('/api/access/links').set('Cookie', cookie);
    expect(links.body.links[0]).toMatchObject({ status: 'unmatched', member_id: null });
  });
});
