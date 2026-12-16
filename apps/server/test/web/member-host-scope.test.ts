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
import { registerEventsRoutes } from '../../src/web/routes/events';
import { registerPagesRoutes } from '../../src/web/routes/pages';
import { EventBus } from '../../src/runtime/event-bus';
import { reservations } from '../../src/storage/gpu-reservations';
import { registerHostsRoutes } from '../../src/web/routes/hosts';
import { setAdminPassword } from '../../src/web/routes/auth';
import { upsertHost } from '../../src/config/hosts';
import { createMember, linkAccountToMember } from '../../src/storage/members';
import { createWebUser } from '../../src/auth/users';
import { insertAlert, insertSilence } from '../../src/storage/alerts';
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
  otherAlertId: number;
  cpuAlertId: number;
  betaAlertId: number;
}

function setup(bus?: EventBus): Harness {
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
  // Own-account account alert: visible to the member.
  const alphaAlertId = insertAlert(fresh.db, {
    host_name: 'alpha-host',
    category: 'user',
    severity: 'warning',
    title: '未加入 docker 组',
    message: '主机 alpha-host 的账号 zhangsan 未加入 docker 组',
    fingerprint: 'user-docker:alpha-host:zhangsan',
  });
  // Another account's alert on the same host: admin/maintenance only.
  const otherAlertId = insertAlert(fresh.db, {
    host_name: 'alpha-host',
    category: 'user',
    severity: 'warning',
    title: '未加入 docker 组',
    message: '主机 alpha-host 的账号 otheruser 未加入 docker 组',
    fingerprint: 'user-docker:alpha-host:otheruser',
  });
  // Host-level maintenance alert: admin only.
  const cpuAlertId = insertAlert(fresh.db, {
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
      if (bus) registerEventsRoutes(instance, { db: fresh.db, bus });
      registerPagesRoutes(instance, { db: fresh.db, config: cfg });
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
  return { fresh, app, cookie, alphaAlertId, otherAlertId, cpuAlertId, betaAlertId };
}

describe('scope=self host visibility', () => {
  it('books linked live GPUs, queues overlapping windows and never returns another member’s booking', async () => {
    const bus = new EventBus();
    const { fresh, app, cookie } = setup(bus);
    app.locals.eventBus = bus;
    const second = createMember(fresh.db, { displayName: '李四' });
    linkAccountToMember(fresh.db, 'alpha-host', 'otheruser', second.id, 'admin');
    const user = createWebUser(fresh.db, { username: 'otheruser', password: 'example-test-1234', role: 'viewer', scope: 'self', memberId: second.id });
    const other = (app.locals.session as SessionManager).createCookie({ logged_in: true, username: user.username,
      role: 'viewer', user_id: user.id, member_id: second.id, scope: 'self', csrf_token: 'csrf-token' });
    const submit = (as: string, body: object) => request(app).post('/api/my/reservations').set('Cookie', as)
      .set('X-CSRF-Token', 'csrf-token').send(body);
    const now = Date.now();
    const slot = { action: 'reserve', host: 'alpha-host', uuid: 'card-a', starts_at: now + 60000, minutes: 60 };
    await submit(cookie, slot).expect(409);
    bus.live.append(slot.host, { sampled_at: now, interval_ms: 1000, quality: 'ok', cpu: 5, memory: 20, source: 'nvml',
      gpus: [{ index: 0, uuid: slot.uuid, name: 'A100', util: 75, temperature: 60, used_mb: 50, total_mb: 100 }] });
    await submit(cookie, { ...slot, host: 'beta-host' }).expect(403);
    await submit(cookie, { ...slot, minutes: -1 }).expect(400);
    const first = await submit(cookie, { ...slot, member_id: second.id }).expect(200);
    expect(first.body.items).toMatchObject([{ status: 'confirmed', gpu_index: 0 }]);
    await submit(cookie, slot).expect(409);
    const queued = await submit(other, slot).expect(200);
    expect(queued.body.items).toMatchObject([{ status: 'queued', ahead: 1 }]);
    expect(JSON.stringify(queued.body)).not.toContain('张三');
    fresh.db.prepare('UPDATE gpu_reservations SET ends_at=? WHERE id=?').run(slot.starts_at + 60000, first.body.items[0].id);
    expect(reservations(fresh.db, config(), second.id, slot.starts_at + 60000).items[0].status).toBe('confirmed');
    const adjacent = await submit(other, { ...slot, starts_at: slot.starts_at + 3600000 }).expect(200);
    expect(adjacent.body.items[1].status).toBe('confirmed');
    await submit(other, { ...slot, starts_at: slot.starts_at + 7200000 }).expect(409);
    const cancel = { action: 'cancel', id: first.body.items[0].id };
    await submit(other, cancel).expect(404);
    await submit(cookie, cancel).expect(200);
    const refreshed = await request(app).get('/api/my/summary?jobs=1').set('Cookie', other).expect(200);
    expect(refreshed.body.reservations.items.map((item: {status: string}) => item.status)).toEqual(['confirmed','confirmed']);
    insertSilence(fresh.db, 'group', 'lab', 'test', new Date(now + 120000), new Date(now + 180000), null);
    await submit(cookie, slot).expect(409);
    expect(reservations(fresh.db, config(), second.id).items.map(item => item.status)).toEqual(['maintenance', 'confirmed']);
    fresh.db.prepare('DELETE FROM host_user_snapshot WHERE username=?').run('otheruser');
    expect(reservations(fresh.db, config(), second.id).items).toEqual([]);
    await submit(other, { ...slot, starts_at: now + 86400000 }).expect(403);
  });

  it('returns recent jobs only for the linked account on its assigned host', async () => {
    const { fresh, app, cookie } = setup();
    const insert = fresh.db.prepare(`INSERT INTO live_job_history (host,account,uuid,pid,first_seen,last_seen,peak_mb)
      VALUES (?,?,'gpu',?,?,?,1024)`);
    const now = Date.now();
    insert.run('alpha-host', 'zhangsan', 123, now, now);
    insert.run('alpha-host', 'otheruser', 456, now, now);
    insert.run('beta-host', 'zhangsan', 789, now, now);
    const response = await request(app).get('/api/my/summary?jobs=1').set('Cookie', cookie).expect(200);
    expect(response.body.hosts).toMatchObject([{ name: 'alpha-host', silenced: false, recent_jobs: [{ pid: 123, peak_mb: 1024 }] }]);
    expect(response.body.hosts[0].recent_jobs[0]).not.toHaveProperty('account');
  });

  it('streams only personal GPU jobs and closes the feed on unbinding', async () => {
    const bus = new EventBus({ heartbeatMs: 0 });
    const { fresh, app, cookie } = setup(bus);
    const server = app.listen(0, '127.0.0.1');
    try {
      await new Promise<void>(resolve => server.once('listening', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected local HTTP server');
      const response = await fetch(`http://127.0.0.1:${address.port}/api/my/events?live=1`, {
        headers: { Cookie: cookie }, signal: AbortSignal.timeout(4000),
      });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let text = '';
      const receive = async (event: string) => {
        while (!text.includes(`event: ${event}\n`)) {
          const { value, done } = await reader.read();
          if (done) throw new Error('Feed ended early');
          text += decoder.decode(value, { stream: true });
        }
      };
      await receive('ready');
      const publish = (name: string) => bus.publish({ type: 'telemetry', sample: bus.live.append(name, {
        source: 'nvml', quality: 'ok', sampled_at: Date.now(), interval_ms: 1000, cpu: 12, memory: 18,
        gpus: [{ name: 'A100', uuid: 'gpu', index: 0, util: 40, temperature: 50, used_mb: 20, total_mb: 81920 }],
        jobs: ['zhangsan', 'otheruser'].map((user, pid) => ({ user, pid, uuid: 'gpu', used_mb: 10 })),
      }) });
      publish('beta-host');
      publish('alpha-host');
      await receive('telemetry');
      expect(text).toContain('zhangsan');
      expect(text).not.toMatch(/otheruser|beta-host/);
      fresh.db.prepare('DELETE FROM server_account_links').run();
      publish('alpha-host');
      expect((await reader.read()).done).toBe(true);
      expect(bus.size).toBe(0);
    } finally {
      bus.close();
      server.closeAllConnections();
      server.close();
    }
  });

  it('limits live snapshots to linked hosts and personal GPU jobs, including on reconnect', async () => {
    const bus = new EventBus();
    const { fresh, app, cookie } = setup(bus);
    for (const name of ['alpha-host', 'beta-host', 'alpha-host']) {
      bus.live.append(name, {
        source: 'nvml', quality: 'ok', sampled_at: Date.now(), interval_ms: 1000, cpu: 12, memory: 18,
        gpus: [{ name: 'A100', uuid: 'gpu', index: 0, util: 40, temperature: 50, used_mb: 20, total_mb: 81920 }],
        jobs: ['zhangsan', 'otheruser'].map((user, pid) => ({ user, pid, uuid: 'gpu', used_mb: 10 })),
      });
    }
    const response = await request(app).get('/api/my/telemetry').set('Cookie', cookie).expect(200);
    expect(response.body.samples).toHaveLength(2);
    expect(response.body.samples[1].jobs).toHaveLength(1);
    expect(response.text).not.toMatch(/otheruser|beta-host/);
    fresh.db.prepare('DELETE FROM server_account_links').run();
    const revoked = await request(app).get('/api/my/telemetry?host=alpha-host').set('Cookie', cookie).expect(200);
    expect(revoked.body.samples).toEqual([]);
  });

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

  it('trims the member host detail alerts to their own account alerts', async () => {
    const h = setup();
    const res = await request(h.app).get('/api/host/alpha-host').set('Cookie', h.cookie);
    expect(res.status).toBe(200);
    expect(res.body.alerts.map((alert: { id: number }) => alert.id)).toEqual([h.alphaAlertId]);
  });

  it('filters collection status by the host allow-list', async () => {
    const h = setup();
    const res = await request(h.app)
      .get('/api/settings/hosts/collection-status?names=alpha-host,beta-host')
      .set('Cookie', h.cookie);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body.statuses)).toEqual(['alpha-host']);
  });

  it('shows a member only their own account alerts, never maintenance or other accounts’ alerts', async () => {
    const h = setup();
    const list = await request(h.app).get('/api/alerts?status=all').set('Cookie', h.cookie);
    expect(list.status).toBe(200);
    expect(list.body.alerts.map((row: { id: number }) => row.id)).toEqual([h.alphaAlertId]);
    expect(list.body.counts.total).toBe(1);
    expect(
      (await request(h.app).get(`/api/alerts/${h.alphaAlertId}`).set('Cookie', h.cookie)).status,
    ).toBe(200);
    for (const hidden of [h.otherAlertId, h.cpuAlertId, h.betaAlertId]) {
      expect(
        (await request(h.app).get(`/api/alerts/${hidden}`).set('Cookie', h.cookie)).status,
      ).toBe(404);
      expect(
        (await request(h.app).get(`/api/alerts/${hidden}/context`).set('Cookie', h.cookie)).status,
      ).toBe(404);
    }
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
      .post(`/api/alerts/${h.otherAlertId}/ack`)
      .set('Cookie', h.cookie)
      .set('X-CSRF-Token', 'csrf-token')
      .send({});
    expect(foreign.status).toBe(404);
    const hostAlert = await request(h.app)
      .post(`/api/alerts/${h.cpuAlertId}/ack`)
      .set('Cookie', h.cookie)
      .set('X-CSRF-Token', 'csrf-token')
      .send({});
    expect(hostAlert.status).toBe(404);
  });
