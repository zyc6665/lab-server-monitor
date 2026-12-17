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
import { createWebUser } from '../../src/auth/users';
import { createWebApp } from '../../src/web/app';
import { registerAccessRoutes } from '../../src/web/routes/access';
import { registerPagesRoutes } from '../../src/web/routes/pages';
import { setAdminPassword } from '../../src/web/routes/auth';
import type { SessionManager } from '../../src/web/session';
import { cleanupStorageTests, freshDb, type FreshDb } from '../storage-helpers';

afterEach(cleanupStorageTests);

const ADMIN_PW = 'correcthorse';

function memberApp(
  fresh: FreshDb,
  servers: Array<{ name: string; host: string }> = [],
): { app: Express; cookie: string; memberId: number } {
  setAdminPassword(fresh.db, { newPassword: ADMIN_PW, username: 'admin' });
  const config = { servers } as never;
  const app = createWebApp({
    db: fresh.db,
    config,
    mountStatic: false,
    registerRoutes: (instance) => {
      registerPagesRoutes(instance, { db: fresh.db, config, appVersion: 'test' });
    },
  });
  const member = createMember(fresh.db, { displayName: '张三', email: 'zhangs@example.test' });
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
  return { app, cookie, memberId: member.id };
}

function adminApp(fresh: FreshDb): { app: Express; cookie: string } {
  setAdminPassword(fresh.db, { current: ADMIN_PW, newPassword: ADMIN_PW, username: 'admin' });
  const app = createWebApp({
    db: fresh.db,
    config: { servers: [] } as never,
    mountStatic: false,
    registerRoutes: (instance) => registerAccessRoutes(instance, { db: fresh.db, appVersion: 'test' }),
  });
  const cookie = (app.locals.session as SessionManager).createCookie({
    logged_in: true,
    username: 'admin',
    role: 'admin',
    csrf_token: 't',
  });
  return { app, cookie };
}

describe('member binding requests', () => {
  it('shows the member their own links and lets them ask for a binding', async () => {
    const fresh = freshDb();
    const { app, cookie } = memberApp(fresh);
    const links = await request(app).get('/api/my/links').set('Cookie', cookie);
    expect(links.status).toBe(200);
    expect(links.body.platform.username).toBe('zhangsan');
    expect(links.body.server).toEqual([]);
    expect(links.body.available_hosts).toEqual([]);

    const created = await request(app)
      .post('/api/my/link-requests')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 'csrf-token')
      .send({ host_name: 'gpu01', username: 'zhangs', note: '我的账号' });
    expect(created.status).toBe(201);
    expect(created.body.request.status).toBe('pending');

    const duplicate = await request(app)
      .post('/api/my/link-requests')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 'csrf-token')
      .send({ host_name: 'gpu01', username: 'zhangs' });
    expect(duplicate.status).toBe(409);

    const mine = await request(app).get('/api/my/link-requests?status=all').set('Cookie', cookie);
    expect(mine.body.requests).toHaveLength(1);
  });

  it('lets an admin approve the request, which then shows up on the member page', async () => {
    const fresh = freshDb();
    const member = memberApp(fresh);
    const created = await request(member.app)
      .post('/api/my/link-requests')
      .set('Cookie', member.cookie)
      .set('X-CSRF-Token', 'csrf-token')
      .send({ host_name: 'gpu01', username: 'zhangs' });
    const id = created.body.request.id;

    const admin = adminApp(fresh);
    const pending = await request(admin.app).get('/api/access/link-requests?status=pending').set('Cookie', admin.cookie);
    expect(pending.body.requests).toHaveLength(1);

    const approved = await request(admin.app)
      .post(`/api/access/link-requests/${id}/approve`)
      .set('Cookie', admin.cookie)
      .set('X-CSRF-Token', 't')
      .send({});
    expect(approved.status).toBe(200);
    expect(approved.body.request.status).toBe('approved');

    const links = await request(member.app).get('/api/my/links').set('Cookie', member.cookie);
    expect(links.body.server.map((row: { username: string }) => row.username)).toContain('zhangs');
    const alias = fresh.db.prepare(
      "SELECT value FROM member_aliases WHERE member_id = ? AND kind = 'username'",
    ).get(member.memberId) as { value: string } | undefined;
    expect(alias?.value).toBe('zhangs');
    const members = await request(admin.app).get('/api/access/members').set('Cookie', admin.cookie);
    expect(members.body.members.find((row: { id: number }) => row.id === member.memberId).usernames).toContain('zhangs');
  });

  it('lists configured host names for binding requests without exposing addresses', async () => {
    const fresh = freshDb();
    const member = memberApp(fresh, [
      { name: 'gpu02', host: '10.0.0.22' },
      { name: 'gpu01', host: '10.0.0.11' },
      { name: 'gpu02', host: '10.0.0.23' },
    ]);
    const links = await request(member.app).get('/api/my/links').set('Cookie', member.cookie);
    expect(links.status).toBe(200);
    expect(links.body.available_hosts).toEqual(['gpu01', 'gpu02']);
    expect(links.body.server).toEqual([]);
    expect(JSON.stringify(links.body)).not.toContain('10.0.0.');
  });

  it('lets an admin reject a request', async () => {
    const fresh = freshDb();
    const member = memberApp(fresh);
    const created = await request(member.app)
      .post('/api/my/link-requests')
      .set('Cookie', member.cookie)
      .set('X-CSRF-Token', 'csrf-token')
      .send({ host_name: 'gpu02', username: 'notme' });
    const id = created.body.request.id;
    const admin = adminApp(fresh);
    const rejected = await request(admin.app)
      .post(`/api/access/link-requests/${id}/reject`)
      .set('Cookie', admin.cookie)
      .set('X-CSRF-Token', 't')
      .send({ note: '请本人联系管理员' });
    expect(rejected.status).toBe(200);
    expect(rejected.body.request.status).toBe('rejected');
  });
});
