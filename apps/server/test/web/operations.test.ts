/**
 * Admin operation-center page + snapshot API.
 *
 * The snapshot is intentionally a thin aggregation over the readers used by the
 * individual pages; these tests seed one of each problem so a regression in the
 * aggregation (or in the admin-only gate) fails loudly.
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

import type { AppConfig } from '../../src/config/config';
import type { ScheduledTaskInfo } from '../../src/runtime/scheduler';
import { insertAlert } from '../../src/storage/alerts';
import { openDatabase } from '../../src/storage/db';
import { createMember } from '../../src/storage/members';
import { initSchema } from '../../src/storage/schema';
import { recordTaskRunFinish, recordTaskRunStart } from '../../src/storage/task-runs';
import { createWebApp } from '../../src/web/app';
import { setAdminPassword } from '../../src/web/routes/auth';
import type { TasksSchedulerSource } from '../../src/web/routes/tasks';
import { registerOperationsRoutes } from '../../src/web/routes/operations';
import type { SessionManager } from '../../src/web/session';

const CSRF_TOKEN = 'csrf-token-for-operations-tests';
const openDbs: Array<ReturnType<typeof openDatabase>> = [];

function memoryDb(): ReturnType<typeof openDatabase> {
  const db = openDatabase(':memory:');
  initSchema(db);
  openDbs.push(db);
  return db;
}

afterEach(() => {
  for (const db of openDbs.splice(0)) {
    try {
      db.close();
    } catch {
      // already closed
    }
  }
});

function makeConfig(): AppConfig {
  return {
    dbPath: ':memory:',
    host: '127.0.0.1',
    port: 0,
    dataDir: '',
    logDir: '',
    servers: [],
    appVersion: 'test',
  };
}

/** Scheduler stub: one overdue task unless overridden. */
function schedulerSource(tasks: Partial<ScheduledTaskInfo>[] = []): TasksSchedulerSource {
  const infos: ScheduledTaskInfo[] = tasks.map((task) => ({
    name: 'collect',
    schedule: '每 5 分钟',
    kind: 'interval',
    interval_seconds: 300,
    hhmm: null,
    weekday: null,
    running: false,
    next_run_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    ...task,
  }));
  return {
    taskInfos: () => infos,
    isRunning: () => false,
    runTaskNow: async () => ({ runId: 1 }),
  };
}

function setup(options: { role?: 'admin' | 'viewer'; scope?: 'all' | 'self'; scheduler?: TasksSchedulerSource } = {}) {
  const db = memoryDb();
  setAdminPassword(db, { newPassword: 'admin-password-1', username: 'admin' });
  const config = makeConfig();
  const app = createWebApp({
    db,
    config,
    mountStatic: false,
    registerRoutes: (instance: Express) => {
      registerOperationsRoutes(instance, {
        db,
        config,
        appVersion: 'test',
        scheduler: options.scheduler ?? schedulerSource(),
      });
    },
  });
  const cookie = (app.locals.session as SessionManager).createCookie({
    logged_in: true,
    username: options.role ?? 'admin',
    role: options.role ?? 'admin',
    scope: options.scope ?? 'all',
    member_id: options.scope === 'self' ? 1 : null,
    csrf_token: CSRF_TOKEN,
  });
  return { db, app, cookie };
}

describe('operations center', () => {
  it('lets administrators set the advisory booking limit and release a reservation', async () => {
    const { db, app, cookie } = setup();
    const member = createMember(db, { displayName: '实验成员' });
    const submit = (body: object) => request(app).post('/api/operations/reservations').set('Cookie', cookie)
      .set('X-CSRF-Token', CSRF_TOKEN).send(body);
    await submit({ action: 'quota', member_id: member.id, quota: -1 }).expect(400);
    await submit({ action: 'quota', member_id: member.id, quota: 4 }).expect(200);
    const now = Date.now();
    const row = db.prepare(`INSERT INTO gpu_reservations(member_id,host,uuid,gpu_index,starts_at,ends_at)
      VALUES (?,'lab','card-a',0,?,?)`).run(member.id, now, now + 60000);
    const result = await request(app).get('/api/operations').set('Cookie', cookie).expect(200);
    expect(result.body.reservations.members).toMatchObject([{ member_id: member.id, quota: 4 }]);
    expect(result.body.reservations.items).toHaveLength(1);
    const released = await submit({ action: 'cancel', id: row.lastInsertRowid }).expect(200);
    expect(released.body.items).toEqual([]);
  });

  it('includes incidents outside the newest 500 in counts and the critical-first preview', async () => {
    const { db, app, cookie } = setup();
    db.exec(`WITH RECURSIVE sequence(value) AS (
      SELECT 1 UNION ALL SELECT value + 1 FROM sequence WHERE value < 503
    ) INSERT INTO alerts (created_at, host_name, fingerprint, severity, sla_due_at)
      SELECT '2026-01-01', 'gpu-1', 'disk-' || value,
             CASE WHEN value = 1 THEN 'critical' ELSE 'warning' END,
             CASE WHEN value = 1 THEN '2025-01-01' END FROM sequence`);
    const result = await request(app).get('/api/operations').set('Cookie', cookie);
    expect(result.body.summary).toMatchObject({ alerts_active: 503, alerts_overdue: 1, alerts_unassigned: 503 });
    expect(result.body.summary.alerts_unconfirmed).toBe(503);
    expect(result.body.telemetry.week).toEqual([]);
    expect(result.body.alerts.items).toHaveLength(6);
    expect(result.body.alerts.items[0]).toMatchObject({ id: 1, severity: 'critical' });
  });

  it('requires authentication and admin role', async () => {
    const anonymous = setup();
    expect((await request(anonymous.app).get('/api/operations')).status).toBe(401);
    expect((await request(anonymous.app).get('/operations')).headers.location).toBe('/login');

    const viewer = setup({ role: 'viewer' });
    expect((await request(viewer.app).get('/api/operations').set('Cookie', viewer.cookie)).status).toBe(403);
    expect((await request(viewer.app).get('/operations').set('Cookie', viewer.cookie)).headers.location).toBe('/my');

    const self = setup({ role: 'viewer', scope: 'self' });
    expect((await request(self.app).get('/operations').set('Cookie', self.cookie)).headers.location).toBe('/my');
    const denied = await request(self.app).get('/api/operations').set('Cookie', self.cookie);
    expect(denied.status).toBe(403);
    expect(denied.body).toEqual({ error: 'forbidden', scope: 'self' });
  });

  it('renders the admin page', async () => {
    const harness = setup();
    const res = await request(harness.app).get('/operations').set('Cookie', harness.cookie);
    expect(res.status).toBe(200);
    expect(res.text).toContain('操作中心');
    expect(res.text).toContain('/static/pages/operations.js');
    expect(res.text).toContain('待处理告警');
  });

  it('aggregates alerts, failed tasks, account links and members', async () => {
    const harness = setup({ scheduler: schedulerSource([{ name: 'collect' }]) });
    const overdue = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    insertAlert(
      harness.db,
      {
        host_name: 'alpha-host',
        category: 'cpu',
        severity: 'critical',
        title: 'CPU 持续过高',
        message: 'load 很高',
        fingerprint: 'cpu:alpha-host',
      },
      { slaDueAt: overdue },
    );
    insertAlert(harness.db, {
      host_name: 'beta-host',
      category: 'memory',
      severity: 'warning',
      title: '内存偏高',
      message: 'memory 高',
      fingerprint: 'mem:beta-host',
    });

    const runId = recordTaskRunStart(harness.db, {
      task: 'collect',
      trigger: 'schedule',
      startedAt: overdue,
    });
    recordTaskRunFinish(harness.db, runId, {
      status: 'error',
      finishedAt: new Date().toISOString(),
      durationMs: 1200,
      error: 'ssh timeout',
    });

    const member = createMember(harness.db, { displayName: '张三' });
    harness.db
      .prepare(
        `INSERT INTO server_account_links
           (host_name, username, member_id, status, confidence, manual, created_at, updated_at)
         VALUES ('alpha-host', 'zhangsan', ?, 'conflict', 0.5, 0, ?, ?)`,
      )
      .run(member.id, overdue, overdue);
    harness.db
      .prepare(
        `INSERT INTO server_account_links
           (host_name, username, member_id, status, confidence, manual, created_at, updated_at)
         VALUES ('beta-host', 'lisi', NULL, 'unmatched', 0, 0, ?, ?)`,
      )
      .run(overdue, overdue);

    const res = await request(harness.app).get('/api/operations').set('Cookie', harness.cookie);
    expect(res.status).toBe(200);
    expect(res.body.summary.alerts_active).toBe(2);
    expect(res.body.summary.alerts_overdue).toBe(1);
    expect(res.body.summary.alerts_unassigned).toBe(2);
    expect(res.body.summary.tasks_failed).toBe(1);
    expect(res.body.summary.links_conflict).toBe(1);
    expect(res.body.summary.links_unmatched).toBe(1);
    expect(res.body.summary.members_without_login).toBe(1);
    expect(res.body.alerts.items[0]).toMatchObject({ host: 'alpha-host', severity: 'critical' });
    expect(res.body.tasks.items[0]).toMatchObject({ name: 'collect', last_ok: false });
    expect(res.body.accounts.conflicts[0]).toMatchObject({ username: 'zhangsan', status: 'conflict' });
    expect(res.body.recent.audit).toEqual([]);
  });
});
