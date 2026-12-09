import type { Express } from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/storage/dpapi', () => ({
  dpapiAvailable: () => true,
  protect: (buffer: Buffer) => Buffer.from(buffer),
  unprotect: (buffer: Buffer) => Buffer.from(buffer),
  DpapiUnavailableError: class DpapiUnavailableError extends Error {},
}));

import { insertAlert } from '../../src/storage/alerts';
import { fetchAlertContext } from '../../src/storage/metrics-read';
import { createWebApp } from '../../src/web/app';
import { registerAlertsRoutes } from '../../src/web/routes/alerts';
import { setAdminPassword } from '../../src/web/routes/auth';
import type { AppConfig } from '../../src/config/config';
import type { SessionManager } from '../../src/web/session';
import { cleanupStorageTests, freshDb, type TestDb } from '../storage-helpers';

afterEach(cleanupStorageTests);

const CREATED = '2026-12-10T10:00:00.000Z';

function addPoint(db: TestDb, at: string, cpu: number): void {
  db.prepare(
    `INSERT INTO host_metrics_history
       (collected_at, host_name, host, success, cpu_usage_percent, memory_used_mb, memory_total_mb)
     VALUES (?, 'gpu-01', '10.0.0.1:22', 1, ?, 1000, 4000)`,
  ).run(at, cpu);
}

function seedAlert(db: TestDb): number {
  return insertAlert(
    db,
    {
      host_name: 'gpu-01',
      category: 'system',
      severity: 'critical',
      title: 'CPU 高',
      message: 'CPU 98%',
      fingerprint: 'system:gpu-01:cpu',
      reasons: [],
    },
    { createdAt: CREATED },
  );
}

describe('fetchAlertContext', () => {
  it('returns the preceding sample and the ±30 minute window', () => {
    const { db } = freshDb();
    const id = seedAlert(db);
    addPoint(db, '2026-12-10T09:00:00.000Z', 1); // outside the window
    addPoint(db, '2026-12-10T09:45:00.000Z', 50);
    addPoint(db, '2026-12-10T10:00:00.000Z', 98);
    addPoint(db, '2026-12-10T10:25:00.000Z', 80);
    addPoint(db, '2026-12-10T10:40:00.000Z', 10); // outside the window

    const row = db.prepare('SELECT * FROM alerts WHERE id = ?').get(id) as never;
    const context = fetchAlertContext(db, row, { windowMinutes: 30 });
    expect(context.series.map((point) => point.cpu)).toEqual([50, 98, 80]);
    expect(context.point?.cpu).toBe(98);
  });

  it('returns null/empty when the host has no history', () => {
    const { db } = freshDb();
    const id = seedAlert(db);
    const row = db.prepare('SELECT * FROM alerts WHERE id = ?').get(id) as never;
    expect(fetchAlertContext(db, row)).toEqual({ alert: row, point: null, series: [] });
  });
});

function setup(): { fresh: ReturnType<typeof freshDb>; app: Express; auth: Record<string, string> } {
  const fresh = freshDb();
  setAdminPassword(fresh.db, { newPassword: 'secret-pass', username: 'admin' });
  const config: AppConfig = {
    dbPath: '/tmp/c.db',
    host: '127.0.0.1',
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
    csrf_token: 'csrf-ctx',
  });
  return { fresh, app, auth: { Cookie: cookie, 'X-CSRF-Token': 'csrf-ctx' } };
}

describe('GET /api/alerts/:id/context', () => {
  it('serves the context for an existing alert', async () => {
    const { fresh, app, auth } = setup();
    const id = seedAlert(fresh.db);
    addPoint(fresh.db, '2026-12-10T10:00:00.000Z', 98);
    const res = await request(app).get(`/api/alerts/${id}/context`).set(auth);
    expect(res.status).toBe(200);
    expect(res.body.alert.id).toBe(id);
    expect(res.body.point.cpu).toBe(98);
    expect(res.body.series).toHaveLength(1);
    expect(Array.isArray(res.body.timeline)).toBe(true);
  });

  it('404s for an unknown alert id', async () => {
    const { app, auth } = setup();
    expect((await request(app).get('/api/alerts/9999/context').set(auth)).status).toBe(404);
  });
});
