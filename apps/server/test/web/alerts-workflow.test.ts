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
import { setAdminPassword } from '../../src/web/routes/auth';
import { saveSection } from '../../src/config/service';
import { insertAlert, getAlert } from '../../src/storage/alerts';
import type { AppConfig } from '../../src/config/config';
import type { SessionManager } from '../../src/web/session';
import { cleanupStorageTests, freshDb, type FreshDb } from '../storage-helpers';

const CSRF = 'csrf-alert-workflow';
afterEach(cleanupStorageTests);

function setup(options: { mode?: 'admin' | 'user' } = {}): {
  fresh: FreshDb;
  app: Express;
  auth: Record<string, string>;
} {
  const fresh = freshDb();
  setAdminPassword(fresh.db, { newPassword: 'secret-pass', username: 'admin' });
  if (options.mode === 'user') {
    saveSection(fresh.db, 'monitoring', { mode: 'user', member_account: 'student' });
  }
  const config: AppConfig = {
    dbPath: '/tmp/x.db',
    host: '0.0.0.0',
    port: 8080,
    dataDir: '',
    logDir: '',
    servers: [],
    appVersion: 'test',
  };
  const app = createWebApp({
    db: fresh.db,
    config,
    mountStatic: false,
    registerRoutes: (instance) => {
      registerAlertsRoutes(instance, { db: fresh.db, config, appVersion: 'test' });
    },
  });
  const cookie = (app.locals.session as SessionManager).createCookie({
    logged_in: true,
    username: 'admin',
    csrf_token: CSRF,
  });
  return { fresh, app, auth: { Cookie: cookie, 'X-CSRF-Token': CSRF } };
}

function seed(fresh: FreshDb): number {
  return insertAlert(fresh.db, {
    host_name: 'h1',
    category: 'cpu',
    severity: 'warning',
    title: 'CPU 高',
    message: 'cpu > 90',
    fingerprint: 'cpu:h1',
  });
}

describe('alert workflow API', () => {
  it('groups unresolved history without losing old claims, notes or escalation links', async () => {
    const { fresh, app, auth } = setup();
    const { db } = fresh;
    const first = seed(fresh);
    const second = seed(fresh);
    db.prepare("UPDATE alerts SET assignee = 'alice', note = '排查中' WHERE id = ?").run(first);
    db.prepare("UPDATE alerts SET note = '旧记录' WHERE id = ?").run(second);
    insertAlert(db, { host_name: 'h1', category: 'escalation', severity: 'critical', title: '升级',
      message: 'SLA', fingerprint: `escalation:${second}` });
    insertAlert(db, { host_name: 'h2', category: 'cpu', severity: 'critical', title: '其他',
      message: 'CPU', fingerprint: 'cpu:h1' });
    const page = await request(app).get('/api/alerts?host=h1&limit=1').set(auth);
    expect(page.body.counts).toMatchObject({ active: 1, total: 1 });
    expect(page.body.alerts).toMatchObject([{ id: first, severity: 'critical', occurrence_count: 2,
      assignee: 'alice', source_count: 3 }]);
    const detail = await request(app).get(`/api/alerts/${first}`).set(auth);
    expect(detail.body.sources).toMatchObject([{ note: '排查中' }, { note: '旧记录' }, { category: 'escalation' }]);
    await request(app).post(`/api/alerts/${second}/ack`).set(auth).send({});
    const afterAck = await request(app).get('/api/alerts?status=all').set(auth);
    expect(afterAck.body.counts).toMatchObject({ active: 1, acknowledged: 1, total: 2 });
    await request(app).post(`/api/alerts/${first}/resolve`).set(auth).send({ note: '已恢复' });
    const afterResolution = await request(app).get('/api/alerts?status=all').set(auth);
    expect(afterResolution.body.counts).toMatchObject({ active: 1, acknowledged: 0, resolved: 1, total: 2 });
    expect(db.prepare('SELECT note FROM alerts WHERE id = ?').pluck().get(second)).toBe('旧记录');
    expect(db.prepare('SELECT COUNT(*) FROM alerts').pluck().get()).toBe(4);
  });

  it('paginates the same filtered incident set used for counts', async () => {
    const { fresh, app, auth } = setup();
    const first = seed(fresh);
    insertAlert(fresh.db, { host_name: 'h1', category: 'cpu', severity: 'critical', title: '第二条',
      message: 'CPU', fingerprint: 'cpu:h1:2' });
    insertAlert(fresh.db, { host_name: 'h2', category: 'cpu', severity: 'critical', title: '其他',
      message: 'CPU', fingerprint: 'cpu:h1' });
    const page = await request(app).get('/api/alerts?host=h1&limit=1&offset=1').set(auth);
    expect(page.body.counts).toMatchObject({ active: 2, total: 2 });
    expect(page.body.alerts).toMatchObject([{ id: first }]);
    expect(page.body.pagination).toMatchObject({ limit: 1, offset: 1, total: 2 });
  });

  it('returns detail with a derived timeline and 404 for an unknown id', async () => {
    const { fresh, app, auth } = setup();
    const id = seed(fresh);
    const res = await request(app).get(`/api/alerts/${id}`).set(auth);
    expect(res.status).toBe(200);
    expect(res.body.alert.id).toBe(id);
    expect(res.body.timeline[0].kind).toBe('created');
    expect((await request(app).get('/api/alerts/9999').set(auth)).status).toBe(404);
  });

  it('assigns, acknowledges with metadata, notes and resolves', async () => {
    const { fresh, app, auth } = setup();
    const id = seed(fresh);

    expect(
      (await request(app).post(`/api/alerts/${id}/assign`).set(auth).send({ assignee: 'alice' }))
        .status,
    ).toBe(200);
    expect(getAlert(fresh.db, id)?.assignee).toBe('alice');

    expect(
      (
        await request(app)
          .post(`/api/alerts/${id}/ack`)
          .set(auth)
          .send({ assignee: 'bob', note: '看一下' })
      ).status,
    ).toBe(200);
    let row = getAlert(fresh.db, id);
    expect(row?.status).toBe('acknowledged');
    expect(row?.acknowledged_by).toBe('admin');
    expect(row?.note).toBe('看一下');

    await request(app).post(`/api/alerts/${id}/note`).set(auth).send({ note: '已定位' });
    expect(getAlert(fresh.db, id)?.note).toBe('已定位');

    expect(
      (await request(app).post(`/api/alerts/${id}/resolve`).set(auth).send({ note: '恢复' }))
        .status,
    ).toBe(200);
    row = getAlert(fresh.db, id);
    expect(row?.status).toBe('resolved');
    expect(row?.resolved_at).toBeTruthy();
  });

  it('rejects workflow writes for unknown ids and invalid payloads', async () => {
    const { fresh, app, auth } = setup();
    expect((await request(app).post('/api/alerts/999/assign').set(auth).send({ assignee: 'a' })).status).toBe(404);
    expect((await request(app).post('/api/alerts/999/resolve').set(auth).send({})).status).toBe(404);
    const id = seed(fresh);
    expect((await request(app).post(`/api/alerts/${id}/note`).set(auth).send({})).status).toBe(400);
  });

  it('filters the list and returns distinct assignees', async () => {
    const { fresh, app, auth } = setup();
    const first = seed(fresh);
    const second = insertAlert(fresh.db, {
      host_name: 'h2',
      category: 'disk',
      severity: 'critical',
      title: '磁盘',
      message: 'm',
      fingerprint: 'disk:h2',
    });
    await request(app).post(`/api/alerts/${first}/assign`).set(auth).send({ assignee: 'alice' });
    await request(app).post(`/api/alerts/${second}/assign`).set(auth).send({ assignee: 'bob' });

    const all = await request(app).get('/api/alerts?status=all').set(auth);
    expect(all.body.assignees).toEqual(['alice', 'bob']);
    const filtered = await request(app).get('/api/alerts?status=all&assignee=alice').set(auth);
    expect(filtered.body.alerts.map((row: { id: number }) => row.id)).toEqual([first]);
  });

  it('returns 403 for workflow calls in user mode', async () => {
    const { fresh, app, auth } = setup({ mode: 'user' });
    const id = seed(fresh);
    const res = await request(app).post(`/api/alerts/${id}/assign`).set(auth).send({ assignee: 'a' });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('admin_only');
  });
});
