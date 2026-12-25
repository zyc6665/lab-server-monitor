import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/storage/dpapi', () => ({
  dpapiAvailable: () => true,
  protect: (buffer: Buffer) => Buffer.from(buffer),
  unprotect: (buffer: Buffer) => Buffer.from(buffer),
  DpapiUnavailableError: class DpapiUnavailableError extends Error {},
}));

import { createApiToken, verifyApiToken } from '../../src/storage/api-tokens';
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
    expect(res.text).toContain('批量账号');
    expect(res.text).toContain('批量服务器账号');
    expect(res.text).toContain('课题组');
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

  it('keeps the Chinese name apart from the server logins and matches them right away', async () => {
    const { db, app, cookie } = build();
    db.prepare(
      `INSERT INTO host_user_snapshot (host_name, username, uid, gid, shell, collected_at)
       VALUES ('gpu01', 'zhangs', 1001, 1001, '/bin/bash', datetime('now'))`,
    ).run();
    const res = await request(app)
      .post('/api/access/users')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({
        username: 'zhangsan',
        password: 'correcthorse',
        role: 'viewer',
        display_name: '张三',
        server_usernames: 'zhangs、zsan',
      });
    expect(res.status).toBe(201);
    expect(res.body.usernames).toEqual(['zhangsan', 'zhangs', 'zsan']);
    const members = await request(app).get('/api/access/members').set('Cookie', cookie);
    expect(members.body.members[0]).toMatchObject({
      display_name: '张三',
      login_username: 'zhangsan',
      usernames: ['zhangsan', 'zhangs', 'zsan'],
      account_count: 1,
    });
    const links = await request(app).get('/api/access/links?status=auto').set('Cookie', cookie);
    expect(links.body.links).toEqual([
      expect.objectContaining({
        host_name: 'gpu01', username: 'zhangs', status: 'auto', member_id: res.body.user.member_id,
      }),
    ]);
  });

  it('auto-matches a newly added member alias and reports status counts', async () => {
    const { db, app, cookie } = build();
    db.prepare(
      `INSERT INTO host_user_snapshot (host_name, username, uid, gid, shell, collected_at)
       VALUES ('gpu01', 'zhangsan', 1001, 1001, '/bin/bash', datetime('now'))`,
    ).run();
    const member = await request(app)
      .post('/api/access/members')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ display_name: '张三' });
    expect(member.status).toBe(201);
    const alias = await request(app)
      .post(`/api/access/members/${member.body.member.id}/aliases`)
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ kind: 'username', value: 'zhangsan' });
    expect(alias.status).toBe(201);

    const links = await request(app).get('/api/access/links').set('Cookie', cookie);
    expect(links.body.links).toEqual([
      expect.objectContaining({
        host_name: 'gpu01', username: 'zhangsan', status: 'auto', member_id: member.body.member.id,
      }),
    ]);
    expect(links.body.counts).toMatchObject({ total: 1, auto: 1, unmatched: 0, conflict: 0 });

    const attention = await request(app).get('/api/access/links?status=attention').set('Cookie', cookie);
    expect(attention.body.links).toEqual([]);
    const hostFiltered = await request(app).get('/api/access/links?host=gpu01').set('Cookie', cookie);
    expect(hostFiltered.body.counts).toMatchObject({ total: 1, auto: 1 });
  });

  it('adds server logins to an existing account and reports names owned by others', async () => {
    const { app, cookie } = build();
    const first = await request(app)
      .post('/api/access/users')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ username: 'zhangsan', password: 'correcthorse', role: 'viewer', display_name: '张三' });
    await request(app)
      .post('/api/access/users')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ username: 'lisi', password: 'correcthorse', role: 'viewer', display_name: '李四' });
    const patched = await request(app)
      .patch(`/api/access/users/${first.body.user.id}`)
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ server_usernames: ['zhangs', 'lisi'] });
    expect(patched.status).toBe(200);
    expect(patched.body.usernames).toEqual(['zhangsan', 'zhangs']);
    expect(patched.body.conflicts).toEqual(['lisi']);
  });

  it('syncs server usernames on edit: adds new logins and removes deleted ones', async () => {
    const { db, app, cookie } = build();
    const created = await request(app)
      .post('/api/access/users')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({
        username: 'fuyp',
        password: 'correcthorse',
        role: 'viewer',
        display_name: '付',
        server_usernames: ['fuyp', 'fuyp2'],
      });
    expect(created.status).toBe(201);
    expect(created.body.usernames).toEqual(['fuyp', 'fuyp2']);

    // Editing another field without server_usernames leaves aliases untouched.
    const roleOnly = await request(app)
      .patch(`/api/access/users/${created.body.user.id}`)
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ display_name: '付二' });
    expect(roleOnly.status).toBe(200);
    expect(roleOnly.body.usernames).toEqual(['fuyp', 'fuyp2']);

    const replaced = await request(app)
      .patch(`/api/access/users/${created.body.user.id}`)
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ server_usernames: ['fuyp2', 'fuyp3'] });
    expect(replaced.status).toBe(200);
    expect(replaced.body.usernames).toEqual(['fuyp', 'fuyp2', 'fuyp3']);
    const aliases = db.prepare(
      "SELECT value FROM member_aliases WHERE member_id = ? AND kind = 'username' ORDER BY value",
    ).all(created.body.user.member_id) as Array<{ value: string }>;
    expect(aliases.map((row) => row.value)).toEqual(['fuyp2', 'fuyp3']);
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

  it('stores member classification and filters by it', async () => {
    const { app, cookie } = build();
    const created = await request(app)
      .post('/api/access/members')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({
        display_name: '王五',
        research_group: '视觉组',
        cohort: '2024',
        identity: 'student',
      });
    expect(created.status).toBe(201);
    expect(created.body.member).toMatchObject({
      research_group: '视觉组',
      cohort: '2024',
      identity: 'student',
    });
    const filtered = await request(app)
      .get('/api/access/members?identity=student&research_group=%E8%A7%86%E8%A7%89%E7%BB%84')
      .set('Cookie', cookie);
    expect(filtered.status).toBe(200);
    expect(filtered.body.members).toHaveLength(1);
    expect(filtered.body.members[0].display_name).toBe('王五');
  });

  it('bulk-creates platform accounts for selected members', async () => {
    const { app, cookie } = build();
    const member = await request(app)
      .post('/api/access/members')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ display_name: '赵六', identity: 'student' });
    const id = member.body.member.id;
    await request(app)
      .post(`/api/access/members/${id}/aliases`)
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ kind: 'username', value: 'zhaoliu' });
    const bulk = await request(app)
      .post('/api/access/users/bulk')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({
        member_ids: [id],
        role: 'viewer',
        scope: 'self',
        password: 'correcthorse',
      });
    expect(bulk.status).toBe(201);
    expect(bulk.body.created).toHaveLength(1);
    expect(bulk.body.created[0]).toMatchObject({ username: 'zhaoliu', member_id: id, scope: 'self' });
    const options = await request(app).get('/api/access/options').set('Cookie', cookie);
    expect(options.status).toBe(200);
    expect(Array.isArray(options.body.hosts)).toBe(true);
    expect(typeof options.body.write_enabled).toBe('boolean');
  });

  it('revokes API tokens on member disable and supports one-click restore_access', async () => {
    const { db, app, cookie } = build();
    const created = await request(app)
      .post('/api/access/members')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({
        display_name: '陈七',
        server_usernames: ['chenqi'],
        create_login: { username: 'chenqi', password: 'correcthorse', role: 'viewer' },
      });
    expect(created.status).toBe(201);
    const memberId = created.body.member.id as number;
    expect(created.body.user).toMatchObject({ username: 'chenqi', member_id: memberId });

    await request(app)
      .post('/api/access/links')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ host_name: 'gpu01', username: 'chenqi', member_id: memberId });

    const token = createApiToken(db, { name: 'cli', role: 'viewer', scope: 'self', memberId });
    expect(verifyApiToken(db, token.token)).not.toBeNull();

    const membersBefore = await request(app).get('/api/access/members').set('Cookie', cookie);
    const row = (membersBefore.body.members as Array<Record<string, unknown>>).find((m) => m.id === memberId);
    expect(row).toMatchObject({
      token_count: 1,
      linked_hosts: [{ host_name: 'gpu01', username: 'chenqi', status: 'confirmed' }],
    });

    const disabled = await request(app)
      .patch(`/api/access/members/${memberId}`)
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ status: 'disabled' });
    expect(disabled.status).toBe(200);
    expect(verifyApiToken(db, token.token)).toBeNull();

    const restored = await request(app)
      .patch(`/api/access/members/${memberId}`)
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ status: 'active', restore_access: true });
    expect(restored.status).toBe(200);
    const userAfter = listWebUsers(db).find((u) => u.member_id === memberId);
    expect(userAfter?.disabled).toBe(0);
    const membersAfter = await request(app).get('/api/access/members').set('Cookie', cookie);
    const restoredRow = (membersAfter.body.members as Array<Record<string, unknown>>).find((m) => m.id === memberId);
    expect(restoredRow).toMatchObject({ account_count: 1 });
  });

  it('prevents disabling last-admin member and blocks admin self-disable / self-delete', async () => {
    const { db, app, cookie } = build();
    const admin = listWebUsers(db)[0];
    const selfMember = await request(app)
      .post('/api/access/members')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ display_name: '管理员本人' });
    const memberId = selfMember.body.member.id as number;
    await request(app)
      .patch(`/api/access/users/${admin.id}`)
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ member_id: memberId });

    // Only 1 admin -> disabling bound member must fail with 409 last_admin.
    const disableLastAdminMember = await request(app)
      .patch(`/api/access/members/${memberId}`)
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ status: 'disabled' });
    expect(disableLastAdminMember.status).toBe(409);
    expect(disableLastAdminMember.body.error).toBe('last_admin');

    // Add a second admin -> self-disable and self-delete must still be blocked with self_action.
    const admin2 = await request(app)
      .post('/api/access/users')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ username: 'admin2', password: 'correcthorse', role: 'admin', display_name: '副管理员' });
    expect(admin2.status).toBe(201);

    const selfDisable = await request(app)
      .patch(`/api/access/users/${admin.id}`)
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ disabled: true });
    expect(selfDisable.status).toBe(409);
    expect(selfDisable.body.error).toBe('self_action');

    const selfDelete = await request(app)
      .delete(`/api/access/users/${admin.id}`)
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't');
    expect(selfDelete.status).toBe(409);
    expect(selfDelete.body.error).toBe('self_action');

    // Deleting another user with delete_member=true removes both records cleanly.
    const removed = await request(app)
      .delete(`/api/access/users/${admin2.body.user.id}`)
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ delete_member: true });
    expect(removed.status).toBe(200);
    expect(removed.body.deleted_member).toBe(true);
  });

  it('supports editing member server_usernames and cascading web_user_action on member delete', async () => {
    const { db, app, cookie } = build();
    const created = await request(app)
      .post('/api/access/users')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ username: 'zhouba', password: 'correcthorse', role: 'viewer', display_name: '周八' });
    const memberId = created.body.user.member_id as number;
    const userId = created.body.user.id as number;

    const synced = await request(app)
      .patch(`/api/access/members/${memberId}`)
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ server_usernames: ['zhouba', 'zba'] });
    expect(synced.status).toBe(200);
    expect(synced.body.usernames).toEqual(['zhouba', 'zba']);

    const del = await request(app)
      .delete(`/api/access/members/${memberId}`)
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ web_user_action: 'disable' });
    expect(del.status).toBe(200);
    const afterUser = listWebUsers(db).find((u) => u.id === userId);
    expect(afterUser?.disabled).toBe(1);
    expect(afterUser?.member_id).toBeNull();
  });
});
