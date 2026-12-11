import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/storage/dpapi', () => ({
  dpapiAvailable: () => true,
  protect: (buffer: Buffer) => Buffer.from(buffer),
  unprotect: (buffer: Buffer) => Buffer.from(buffer),
  DpapiUnavailableError: class DpapiUnavailableError extends Error {},
}));

import type { AppConfig } from '../../src/config/config';
import { createMember } from '../../src/storage/members';
import { nowIsoUtc } from '../../src/storage/time';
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

function insertLink(
  db: ReturnType<typeof freshDb>['db'],
  username: string,
  memberId: number | null,
  expiresAt: string | null,
): void {
  db.prepare(
    `INSERT INTO server_account_links
       (host_name, username, member_id, status, source, confidence, manual,
        last_seen_at, expires_at, created_at, updated_at)
     VALUES ('gpu-1', ?, ?, 'confirmed', 'manual', 1, 1, ?, ?, ?, ?)`,
  ).run(username, memberId, nowIsoUtc(), expiresAt, nowIsoUtc(), nowIsoUtc());
}

describe('account lifecycle API', () => {
  it('returns summary and filtered accounts', async () => {
    const { db, app, cookie } = build();
    const member = createMember(db, { displayName: '张三' });
    insertLink(db, 'expired', member.id, '2026-01-01');
    insertLink(db, 'future', member.id, '2099-01-01');
    insertLink(db, 'orphan', null, null);

    const res = await request(app)
      .get('/api/access/lifecycle?status=all')
      .set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.body.summary.account_expired).toBe(1);
    expect(res.body.summary.orphaned).toBe(1);

    const expired = await request(app)
      .get('/api/access/lifecycle?status=expired')
      .set('Cookie', cookie);
    expect(expired.body.accounts.map((item: { username: string }) => item.username)).toEqual(['expired']);
  });

  it('expires accounts and allows manual disable/enable', async () => {
    const { db, app, cookie } = build();
    const member = createMember(db, { displayName: '李四' });
    insertLink(db, 'expired', member.id, '2026-01-01');
    insertLink(db, 'manual', member.id, null);

    const expire = await request(app)
      .post('/api/access/lifecycle/expire')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't');
    expect(expire.status).toBe(200);
    expect(expire.body.accounts).toBe(1);

    const disable = await request(app)
      .post('/api/access/links/disable')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ host_name: 'gpu-1', username: 'manual', reason: 'left lab' });
    expect(disable.status).toBe(200);

    const enable = await request(app)
      .post('/api/access/links/enable')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ host_name: 'gpu-1', username: 'manual' });
    expect(enable.status).toBe(200);
  });

  it('requires an admin for lifecycle data', async () => {
    const { app, cookie } = build('viewer');
    const res = await request(app).get('/api/access/lifecycle').set('Cookie', cookie);
    expect(res.status).toBe(403);
  });
});
