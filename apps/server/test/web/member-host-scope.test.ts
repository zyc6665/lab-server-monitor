/**
 * Integration tests for `scope=self` host visibility on the central server.
 *
 * A self-scoped member may reach only hosts where they have a linked server
 * account. The tests cover the hosts page/detail, collection status and alerts
 * (list + detail) so a future route cannot quietly bypass the allow-list.
 */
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
import { registerAlertsRoutes } from '../../src/web/routes/alerts';
import { registerHostsRoutes } from '../../src/web/routes/hosts';
import { setAdminPassword } from '../../src/web/routes/auth';
import { upsertHost } from '../../src/config/hosts';
import { createMember, linkAccountToMember } from '../../src/storage/members';
import { createWebUser } from '../../src/auth/users';
import { insertAlert } from '../../src/storage/alerts';
import { saveHostUserSnapshot } from '../../src/storage/users';
import type { AppConfig, HostConfig } from '../../src/config/config';
import type { SessionManager } from '../../src/web/session';
import { cleanupStorageTests, freshDb, type FreshDb } from '../storage-helpers';

afterEach(() => {
  cleanupStorageTests();
});

function host(name: string): HostConfig {
  return {
    name,
    host: `10.0.0.${name === 'alpha-host' ? 1 : 2}`,
    port: 22,
    username: 'root',
    auth: { type: 'password' } as never,
    tags: [],
    disk_mounts: ['/'],
    group: 'lab',
    owner: '',
    location: '',
    notes: '',
    checks: [],
    allow_user_write: false,
  };
}

function config(): AppConfig {
  return {
    dbPath: '/tmp/member-host-scope.db',
    host: '127.0.0.1',
    port: 0,
    dataDir: '',
    logDir: '',
    servers: [host('alpha-host'), host('beta-host')],
    appVersion: 'test',
  };
}

interface Harness {
  fresh: FreshDb;
  app: Express;
  cookie: string;
  alphaAlertId: number;
  betaAlertId: number;
}

function setup(): Harness {
  const fresh = freshDb();
  setAdminPassword(fresh.db, { newPassword: 'secret-password', username: 'admin' });
  upsertHost(fresh.db, {
    name: 'alpha-host',
    host: '10.0.0.1',
    port: 22,
    username: 'root',
    auth_type: 'password',
    password: 'pw',
  }, { writable: true, baseServers: [] });
  upsertHost(fresh.db, {
    name: 'beta-host',
    host: '10.0.0.2',
    port: 22,
    username: 'root',
    auth_type: 'password',
    password: 'pw',
  }, { writable: true, baseServers: [] });
  const member = createMember(fresh.db, { displayName: '张三', email: 'zhangsan@example.test' });
  linkAccountToMember(fresh.db, 'alpha-host', 'zhangsan', member.id, 'admin');
  const user = createWebUser(fresh.db, {
    username: 'zhangsan',
    password: 'secret-password',
    role: 'viewer',
    scope: 'self',
    memberId: member.id,
  });
  saveHostUserSnapshot(fresh.db, 'alpha-host', [
    { username: 'zhangsan', uid: 1001, gid: 1001, in_docker: false, home_exists: true, home_owner: 'zhangsan', data_supported: false },
    { username: 'otheruser', uid: 1002, gid: 1002, in_docker: false, home_exists: true, home_owner: 'otheruser', data_supported: false },
  ]);
  const alphaAlertId = insertAlert(fresh.db, {
    host_name: 'alpha-host',
    category: 'cpu',
    severity: 'warning',
    title: 'alpha alert',
    message: 'alpha',
    fingerprint: 'alpha-fp',
  });
  const betaAlertId = insertAlert(fresh.db, {
    host_name: 'beta-host',
    category: 'cpu',
    severity: 'warning',
    title: 'beta alert',
    message: 'beta',
    fingerprint: 'beta-fp',
  });
  const cfg = config();
  const app = createWebApp({
    db: fresh.db,
    config: cfg,
    mountStatic: false,
    registerRoutes: (instance) => {
      registerHostsRoutes(instance, {
        db: fresh.db,
        config: cfg,
        appVersion: 'test',
        collectionStatus: async (names) =>
          Object.fromEntries((names ?? []).map((name) => [name, { status: 'idle' }])),
      });
      registerAlertsRoutes(instance, { db: fresh.db, config: cfg, appVersion: 'test', writable: false });
    },
  });
  const cookie = (app.locals.session as SessionManager).createCookie({
    logged_in: true,
    username: user.username,
    role: 'viewer',
    user_id: user.id,
    member_id: member.id,
    scope: 'self',
    csrf_token: 'csrf-token',
  });
  return { fresh, app, cookie, alphaAlertId, betaAlertId };
}

describe('scope=self host visibility', () => {
  it('renders only linked hosts on the hosts page', async () => {
    const h = setup();
    const res = await request(h.app).get('/hosts').set('Cookie', h.cookie);
    expect(res.status).toBe(200);
    expect(res.text).toContain('alpha-host');
    expect(res.text).not.toContain('beta-host');
  });

  it('allows the linked host detail and hides other hosts', async () => {
    const h = setup();
    const detail = await request(h.app).get('/host/alpha-host').set('Cookie', h.cookie);
    expect(detail.status).toBe(200);
    expect(detail.text).toContain('zhangsan');
    expect(detail.text).not.toContain('otheruser');
    expect((await request(h.app).get('/host/beta-host').set('Cookie', h.cookie)).status).toBe(404);
    expect((await request(h.app).get('/api/host/alpha-host').set('Cookie', h.cookie)).status).toBe(200);
    expect((await request(h.app).get('/api/host/beta-host').set('Cookie', h.cookie)).status).toBe(404);
  });

  it('filters collection status by the host allow-list', async () => {
    const h = setup();
    const res = await request(h.app)
      .get('/api/settings/hosts/collection-status?names=alpha-host,beta-host')
      .set('Cookie', h.cookie);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.statuses)).toEqual(['alpha-host']);
  });

  it('filters alert lists and hides other hosts’ alert details', async () => {
    const h = setup();
    const list = await request(h.app).get('/api/alerts?status=all').set('Cookie', h.cookie);
    expect(list.status).toBe(200);
    expect(list.body.alerts.map((row: { host_name: string }) => row.host_name)).toEqual(['alpha-host']);
    expect(list.body.counts.total).toBe(1);
    expect(
      (await request(h.app).get(`/api/alerts/${h.alphaAlertId}`).set('Cookie', h.cookie)).status,
    ).toBe(200);
    expect(
      (await request(h.app).get(`/api/alerts/${h.betaAlertId}`).set('Cookie', h.cookie)).status,
    ).toBe(404);
  });

  it('does not expose the server-user APIs to a self viewer', async () => {
    const h = setup();
    for (const path of ['/api/users', '/api/users/history?host=alpha-host', '/api/users/top']) {
      const res = await request(h.app).get(path).set('Cookie', h.cookie);
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: 'forbidden', scope: 'self' });
    }
  });

  it('returns an empty silence list to self members', async () => {
    const h = setup();
    const res = await request(h.app).get('/api/settings/silences').set('Cookie', h.cookie);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ silences: [] });
  });

  it('denies admin-only user APIs and the fleet delivery ledger', async () => {
    const h = setup();
    for (const path of [
      '/api/users/operations',
      '/api/users/refresh-status',
      '/api/users/execute/status',
    ]) {
      const res = await request(h.app).get(path).set('Cookie', h.cookie);
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: 'forbidden', scope: 'self' });
    }
    const failures = await request(h.app)
      .get('/api/alerts/delivery-failures')
      .set('Cookie', h.cookie);
    expect(failures.status).toBe(200);
    expect(failures.body).toEqual({ failures: [] });
  });

  it('rejects an explicit host filter outside the allow-list', async () => {
    const h = setup();
    const res = await request(h.app).get('/api/alerts?host=beta-host').set('Cookie', h.cookie);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'forbidden_host', scope: 'self' });
  });
});

  it('lets a self member acknowledge and note only their own alerts', async () => {
    const h = setup();
    const ack = await request(h.app)
      .post(`/api/alerts/${h.alphaAlertId}/ack`)
      .set('Cookie', h.cookie)
      .set('X-CSRF-Token', 'csrf-token')
      .send({ note: '收到' });
    expect(ack.status).toBe(200);
    const note = await request(h.app)
      .post(`/api/alerts/${h.alphaAlertId}/note`)
      .set('Cookie', h.cookie)
      .set('X-CSRF-Token', 'csrf-token')
      .send({ note: '已处理' });
    expect(note.status).toBe(200);

    const foreign = await request(h.app)
      .post(`/api/alerts/${h.betaAlertId}/ack`)
      .set('Cookie', h.cookie)
      .set('X-CSRF-Token', 'csrf-token')
      .send({});
    expect(foreign.status).toBe(404);
  });
