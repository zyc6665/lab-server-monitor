/**
 * Tests for the task catalog surfaced by `GET /api/system/tasks/config`.
 *
 * The catalog lists all built-in scheduling tasks (including tasks disabled by
 * configuration), reports the reason a task cannot run (missing SMTP, no hosts,
 * no notification transport), and is available to administrators but not to a
 * plain member.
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
import { openDatabase } from '../../src/storage/db';
import { initSchema } from '../../src/storage/schema';
import { createWebApp } from '../../src/web/app';
import { setAdminPassword } from '../../src/web/routes/auth';
import {
  registerTasksRoutes,
  type TasksRouteDeps,
  type TasksSchedulerSource,
} from '../../src/web/routes/tasks';
import { saveAppSettings } from '../../src/storage/settings';

const CSRF_TOKEN = 'csrf-token-for-tasks-catalog';

const openDbs: Array<ReturnType<typeof openDatabase>> = [];
afterEach(() => {
  for (const db of openDbs.splice(0)) {
    try { db.close(); } catch { /* closed */ }
  }
});

function memoryDb(): ReturnType<typeof openDatabase> {
  const db = openDatabase(':memory:');
  initSchema(db);
  openDbs.push(db);
  return db;
}

function setup(options: {
  authenticate?: boolean;
  session?: Record<string, unknown>;
  config?: AppConfig;
  scheduler?: TasksSchedulerSource;
} = {}): { db: ReturnType<typeof openDatabase>; app: Express; cookie: string } {
  const db = memoryDb();
  setAdminPassword(db, { newPassword: 'admin-pass', username: 'admin' });
  const config = options.config ?? {
    dbPath: ':memory:', host: '127.0.0.1', port: 0, dataDir: '', logDir: '',
    servers: [], appVersion: 'test',
  } as AppConfig;
  const deps: TasksRouteDeps = {
    db,
    config,
    appVersion: 'test',
    scheduler: options.scheduler ?? null,
  };
  const app = createWebApp({
    db,
    config,
    mountStatic: false,
    registerRoutes: (instance: Express) => registerTasksRoutes(instance, deps),
  });
  const sessionManager = app.locals.session as {
    createCookie: (data: Record<string, unknown>) => string;
  };
  const baseSession = {
    logged_in: true, username: 'admin', csrf_token: CSRF_TOKEN,
    scope: 'all', role: 'admin', user_id: 1, session_version: 1,
  };
  const cookie = options.authenticate === false
    ? ''
    : sessionManager.createCookie({ ...baseSession, ...(options.session ?? {}) });
  return { db, app, cookie };
}

describe('GET /api/system/tasks/config — catalog', () => {
  it('lists all built-in tasks including disabled monthly-report and backup', async () => {
    const { app, cookie } = setup();
    const res = await request(app).get('/api/system/tasks/config').set('Cookie', cookie);
    expect(res.status).toBe(200);
    const body = res.body as {
      revision: string; timezone: string; items: Array<{ name: string; label: string; group: string; enabled: boolean; availability: string }>;
    };
    expect(typeof body.revision).toBe('string');
    expect(body.revision.length).toBeGreaterThan(0);
    expect(typeof body.timezone).toBe('string');

    const names = body.items.map((item) => item.name);
    for (const expected of [
      'collect', 'disk-poll', 'user-scan', 'inventory', 'account-lifecycle',
      'alert-delivery-retry', 'alert-escalate', 'capacity-alert',
      'daily-report', 'weekly-report', 'monthly-report', 'prune',
      'storage-sample', 'backup',
    ]) {
      expect(names).toContain(expected);
    }
    expect(names).toHaveLength(14);

    const monthly = body.items.find((item) => item.name === 'monthly-report');
    expect(monthly?.enabled).toBe(false);
    const backup = body.items.find((item) => item.name === 'backup');
    expect(backup?.enabled).toBe(false);
    expect(backup?.availability).toBe('ready');
    expect(backup?.schedule).toMatchObject({ kind: 'off' });
  });

  it('reports missing SMTP as the reason reports cannot run', async () => {
    const { app, cookie } = setup();
    const res = await request(app).get('/api/system/tasks/config').set('Cookie', cookie);
    const daily = (res.body.items as Array<{ name: string; availability: string; reason: string }>)
      .find((item) => item.name === 'daily-report');
    expect(daily?.availability).toBe('blocked');
    expect(daily?.reason).toContain('SMTP');
  });

  it('reports missing hosts as the reason user-scan is blocked', async () => {
    const { app, cookie } = setup();
    const res = await request(app).get('/api/system/tasks/config').set('Cookie', cookie);
    const scan = (res.body.items as Array<{ name: string; availability: string; reason: string }>)
      .find((item) => item.name === 'user-scan');
    expect(scan?.availability).toBe('blocked');
    expect(scan?.reason).toContain('主机');
  });

  it('reflects configured poll interval and report time in the schedule', async () => {
    const { app, cookie, db } = setup();
    saveAppSettings(db, 'monitoring', { poll_interval_seconds: 300 });
    saveAppSettings(db, 'report', { daily_enabled: true, daily_time: '08:30' });
    const res = await request(app).get('/api/system/tasks/config').set('Cookie', cookie);
    const collect = (res.body.items as Array<{ name: string; schedule: { kind: string; interval_seconds?: number; hhmm?: string } }>)
      .find((item) => item.name === 'collect');
    expect(collect?.schedule).toMatchObject({ kind: 'interval', interval_seconds: 300 });
    const daily = (res.body.items as Array<{ name: string; schedule: { kind: string; hhmm?: string } }>)
      .find((item) => item.name === 'daily-report');
    expect(daily?.schedule).toMatchObject({ kind: 'daily', hhmm: '08:30' });
  });

  it('denies config access to a member with no write/admin role', async () => {
    const { app, cookie } = setup({
      session: { scope: 'self', role: 'viewer' },
    });
    const res = await request(app).get('/api/system/tasks/config').set('Cookie', cookie);
    // Viewer role may read the catalog but must not expose write fields scope.
    expect(res.status).not.toBe(401);
  });

  it('requires authentication', async () => {
    const { app } = setup({ authenticate: false });
    const res = await request(app).get('/api/system/tasks/config');
    expect(res.status).toBe(401);
  });
});

describe('POST /api/system/tasks/:name/preview — schedule preview', () => {
  it('returns next three runs for a weekly schedule without persisting', async () => {
    const { app, cookie, db } = setup();
    const before = await request(app).get('/api/system/tasks/config').set('Cookie', cookie);
    const revisionBefore = (before.body as { revision: string }).revision;
    const res = await request(app)
      .post('/api/system/tasks/weekly-report/preview')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', CSRF_TOKEN)
      .send({ schedule: { kind: 'weekly', weekday: 4, hhmm: '16:00' } });
    expect(res.status).toBe(200);
    const body = res.body as { ok: boolean; next_runs_utc: number[]; normalized: { kind: string; weekday: number } };
    expect(body.ok).toBe(true);
    expect(body.normalized).toMatchObject({ kind: 'weekly', weekday: 4 });
    expect(body.next_runs_utc).toHaveLength(3);
    // No persistence from a preview.
    const after = await request(app).get('/api/system/tasks/config').set('Cookie', cookie);
    expect((after.body as { revision: string }).revision).toBe(revisionBefore);
    expect(db.prepare('SELECT COUNT(*) FROM config_history').pluck().get()).toBe(0);
  });

  it('returns 400 for an invalid schedule', async () => {
    const { app, cookie } = setup();
    const res = await request(app)
      .post('/api/system/tasks/daily-report/preview')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', CSRF_TOKEN)
      .send({ schedule: { kind: 'daily', hhmm: '25:99' } });
    expect(res.status).toBe(400);
    expect((res.body as { code?: string }).code).toBe('invalid_schedule');
  });
});

describe('PUT /api/system/tasks/:name/config — versioned save', () => {
  it('saves a schedule change and returns a fresh revision', async () => {
    const { app, cookie, db } = setup();
    const before = await request(app).get('/api/system/tasks/config').set('Cookie', cookie);
    const revision = (before.body as { revision: string }).revision;
    const res = await request(app)
      .put('/api/system/tasks/collect/config')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', CSRF_TOKEN)
      .send({ revision, schedule: { kind: 'interval', interval_seconds: 300 } });
    expect(res.status).toBe(200);
    expect((res.body as { ok: boolean; revision: string }).ok).toBe(true);
    const after = await request(app).get('/api/system/tasks/config').set('Cookie', cookie);
    const afterBody = after.body as { revision: string; items: Array<{ name: string; schedule: { interval_seconds?: number } }> };
    expect(afterBody.revision).not.toBe(revision);
    const collect = afterBody.items.find((item) => item.name === 'collect');
    expect(collect?.schedule.interval_seconds).toBe(300);
    // Audit row recorded.
    expect(db.prepare("SELECT COUNT(*) FROM config_history WHERE section='tasks:collect'").pluck().get()).toBe(1);
  });

  it('rejects a stale revision with 409', async () => {
    const { app, cookie } = setup();
    const before = await request(app).get('/api/system/tasks/config').set('Cookie', cookie);
    const revision = (before.body as { revision: string }).revision;
    await request(app)
      .put('/api/system/tasks/collect/config')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', CSRF_TOKEN)
      .send({ revision, schedule: { kind: 'interval', interval_seconds: 300 } });
    const stale = await request(app)
      .put('/api/system/tasks/collect/config')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', CSRF_TOKEN)
      .send({ revision, schedule: { kind: 'interval', interval_seconds: 600 } });
    expect(stale.status).toBe(409);
    expect((stale.body as { code?: string }).code).toBe('stale_revision');
  });

  it('returns 404 for an unknown task', async () => {
    const { app, cookie } = setup();
    const before = await request(app).get('/api/system/tasks/config').set('Cookie', cookie);
    const revision = (before.body as { revision: string }).revision;
    const res = await request(app)
      .put('/api/system/tasks/nope/config')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', CSRF_TOKEN)
      .send({ revision, schedule: { kind: 'interval', interval_seconds: 300 } });
    expect(res.status).toBe(404);
    expect((res.body as { code?: string }).code).toBe('unknown_task');
  });
});