import type { Express } from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/storage/dpapi', () => ({
  dpapiAvailable: () => true,
  protect: (buffer: Buffer) => Buffer.from(buffer),
  unprotect: (buffer: Buffer) => Buffer.from(buffer),
  DpapiUnavailableError: class DpapiUnavailableError extends Error {},
}));

import { AlertEngine, type NotifierProtocol } from '../../src/alerts/engine';
import { SilenceRegistry } from '../../src/alerts/silence';
import { addSilence } from '../../src/config/silences';
import { createWebApp } from '../../src/web/app';
import { registerAlertsRoutes } from '../../src/web/routes/alerts';
import { setAdminPassword } from '../../src/web/routes/auth';
import { insertAlert, insertSilence, listAlerts } from '../../src/storage/alerts';
import type { AppConfig } from '../../src/config/config';
import type { SessionManager } from '../../src/web/session';
import { cleanupStorageTests, freshDb, type FreshDb, type TestDb } from '../storage-helpers';

afterEach(cleanupStorageTests);

const CONFIG = {
  enabled: true,
  desktop_notification: true,
  email: false,
  cooldown_minutes: 60,
  repeat_while_active: false,
  aggregate_by_host: false,
  notify_on_recovery: true,
  consecutive_periods: 1,
  webhook: null,
};

function recorder(): NotifierProtocol & { count: number } {
  const notifier = {
    count: 0,
    dispatch() {
      notifier.count += 1;
      return ['desktop'];
    },
    dispatchBatch(events: unknown[]) {
      notifier.count += 1;
      void events;
      return ['desktop'];
    },
  };
  return notifier;
}

function engine(
  db: TestDb,
  notifier: NotifierProtocol,
  recordSilenced: boolean,
  now?: Date,
): AlertEngine {
  return new AlertEngine({
    db,
    config: CONFIG,
    notifier,
    silences: new SilenceRegistry(db),
    recordSilenced,
    now: now ? () => now : undefined,
  });
}

function event() {
  return {
    host_name: 'gpu-01',
    category: 'system',
    severity: 'warning',
    title: 'CPU 高',
    message: 'CPU 95%',
    fingerprint: 'system:gpu-01:cpu',
    reasons: [],
  };
}

function withinWindow(db: TestDb): void {
  insertSilence(
    db,
    'host',
    'gpu-01',
    '维护',
    '2026-01-01T00:00:00+00:00',
    '2026-01-01T02:00:00+00:00',
    'admin',
  );
}

describe('maintenance windows', () => {
  it('records suppressed rows without notifying while the window is active', async () => {
    const { db } = freshDb();
    withinWindow(db);
    const notifier = recorder();
    const result = await engine(
      db,
      notifier,
      true,
      new Date('2026-01-01T01:00:00.000Z'),
    ).process([event()]);
    expect(result).toEqual([]);
    expect(notifier.count).toBe(0);
    const suppressed = listAlerts(db, { status: 'suppressed' });
    expect(suppressed).toHaveLength(1);
    expect(suppressed[0].suppressed).toBe(1);
    expect(suppressed[0].suppressed_reason).toBe('维护');
  });

  it('drops silenced events when recordSilenced is off', async () => {
    const { db } = freshDb();
    withinWindow(db);
    const notifier = recorder();
    await engine(db, notifier, false, new Date('2026-01-01T01:00:00.000Z')).process([event()]);
    expect(notifier.count).toBe(0);
    expect(listAlerts(db, { status: 'suppressed' })).toEqual([]);
  });

  it('notifies again after the window ends', async () => {
    const { db } = freshDb();
    withinWindow(db);
    const notifier = recorder();
    const events = await engine(
      db,
      notifier,
      true,
      new Date('2026-01-01T03:00:00.000Z'),
    ).process([event()]);
    expect(events).toHaveLength(1);
    expect(notifier.count).toBe(1);
  });

  it('addSilence can keep open alerts open for a maintenance window', () => {
    const { db } = freshDb();
    const alertId = insertAlert(db, event());
    addSilence(
      db,
      'host',
      'gpu-01',
      '维护',
      '2026-01-01T00:00:00+00:00',
      '2026-01-01T02:00:00+00:00',
      'admin',
      { resolveOpen: false },
    );
    expect(listAlerts(db, { status: 'active' }).map((row) => row.id)).toEqual([alertId]);

    addSilence(
      db,
      'host',
      'gpu-01',
      '旧行为',
      '2026-02-01T00:00:00+00:00',
      '2026-02-01T02:00:00+00:00',
      'admin',
    );
    expect(listAlerts(db, { status: 'active' })).toEqual([]);
  });
});

function setup(): { fresh: FreshDb; app: Express; auth: Record<string, string> } {
  const fresh = freshDb();
  setAdminPassword(fresh.db, { newPassword: 'secret-pass', username: 'admin' });
  const config: AppConfig = {
    dbPath: '/tmp/m.db',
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
    csrf_token: 'csrf-maint',
  });
  return { fresh, app, auth: { Cookie: cookie, 'X-CSRF-Token': 'csrf-maint' } };
}

describe('maintenance window API', () => {
  it('creates and deletes a window without resolving open alerts', async () => {
    const { fresh, app, auth } = setup();
    const alertId = insertAlert(fresh.db, event());
    const start = new Date(Date.now() - 3600 * 1000);
    const end = new Date(Date.now() + 3600 * 1000);
    const res = await request(app).post('/api/alerts/maintenance').set(auth).send({
      scope_type: 'host',
      scope: 'gpu-01',
      reason: '更换 GPU',
      starts_at: start.toISOString(),
      ends_at: end.toISOString(),
    });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(listAlerts(fresh.db, { status: 'active' })[0].id).toBe(alertId);

    const list = await request(app).get('/api/settings/silences?active_only=1').set(auth);
    expect(list.body.silences).toHaveLength(1);

    const del = await request(app)
      .delete(`/api/alerts/maintenance/${String(res.body.id)}`)
      .set(auth);
    expect(del.status).toBe(200);
    expect((await request(app).get('/api/settings/silences?active_only=1').set(auth)).body.silences).toEqual([]);
  });

  it('rejects windows longer than 30 days and missing payloads', async () => {
    const { app, auth } = setup();
    const tooLong = await request(app).post('/api/alerts/maintenance').set(auth).send({
      scope_type: 'all',
      reason: 'x',
      starts_at: '2026-01-01T00:00:00.000Z',
      ends_at: '2026-03-01T00:00:00.000Z',
    });
    expect(tooLong.status).toBe(400);
    expect((await request(app).post('/api/alerts/maintenance').set(auth).send({})).status).toBe(400);
    expect((await request(app).delete('/api/alerts/maintenance/999').set(auth)).status).toBe(404);
  });
});
