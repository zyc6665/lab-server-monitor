import type { Express } from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/collect/collectors', () => ({
  collectAllHosts: vi.fn().mockRejectedValue(new Error('Unexpected SSH collection')),
}));

vi.mock('../../src/storage/dpapi', () => ({
  dpapiAvailable: () => true,
  protect: (buffer: Buffer) => Buffer.from(buffer),
  unprotect: (buffer: Buffer) => Buffer.from(buffer),
  DpapiUnavailableError: class DpapiUnavailableError extends Error {},
}));

import { saveHostSnapshot } from '../../src/storage/hosts';
import { normalizeHost, type AppConfig } from '../../src/config/config';
import { saveSection } from '../../src/config/service';
import { buildDailyReport, generateWeeklyReport } from '../../src/report/assemble';
import { openDatabase } from '../../src/storage/db';
import { initSchema } from '../../src/storage/schema';
import { listReportRuns } from '../../src/storage/report-runs';
import {
  createReportSubscription,
  listReportSubscriptions,
  resolveReportRecipients,
} from '../../src/storage/report-subscriptions';
import { createWebApp } from '../../src/web/app';
import { setAdminPassword } from '../../src/web/routes/auth';
import { registerReportsRoutes, type ReportsRouteDeps } from '../../src/web/routes/reports';
import type { SessionManager } from '../../src/web/session';

const CSRF_TOKEN = 'csrf-reports-test';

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
      /* already closed */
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

interface Harness {
  db: ReturnType<typeof openDatabase>;
  app: Express;
  cookie: string;
  sent: Array<{ subject: string; to: string[] }>;
}

function setup(options: {
  snapshots?: boolean;
  authenticate?: boolean;
  smtpReady?: boolean;
  sendImpl?: () => Promise<void>;
} = {}): Harness {
  const db = memoryDb();
  setAdminPassword(db, { newPassword: 'admin-password-1', username: 'admin' });
  if (options.smtpReady !== false) {
    saveSection(db, 'smtp', { host: 'smtp.local', port: 25, from_addr: 'noreply@example.com', to_addrs: ['ops@example.com'] });
  }
  const config = makeConfig();
  const sent: Array<{ subject: string; to: string[] }> = [];
  const deps: ReportsRouteDeps = {
    db,
    config,
    appVersion: 'test',
    buildReports: async (handle) => ({
      daily: buildDailyReport([], { generatedAt: '2026-01-01T00:00:00.000Z', subjectPrefix: '[Test]' }),
      weekly: generateWeeklyReport(handle, { tz: 'UTC' }),
    }),
    sendReport: async (_smtp, message) => {
      if (options.sendImpl) {
        await options.sendImpl();
      }
      sent.push({ subject: message.subject, to: message.to.split(',').map((v) => v.trim()) });
    },
  };
  if (options.snapshots) {
    delete deps.buildReports;
    config.servers.push(normalizeHost({ name: 'gpu-lab', host: '127.0.0.1', username: 'test', auth: { type: 'key', key_path: 'unused' } }));
    saveHostSnapshot(db, {
      host_name: 'gpu-lab', host: '127.0.0.1', success: true,
      metrics: { cpu_usage_percent: 72.3 },
    });
  }
  const app = createWebApp({
    db,
    config,
    mountStatic: false,
    registerRoutes: (instance: Express) => {
      registerReportsRoutes(instance, deps);
    },
  });
  const cookie =
    options.authenticate === false
      ? ''
      : (app.locals.session as SessionManager).createCookie({
          logged_in: true,
          username: 'admin',
          csrf_token: CSRF_TOKEN,
        });
  return { db, app, cookie, sent };
}

describe('reports routes — auth + validation', () => {
  it('401 for the preview API when unauthenticated', async () => {
    const h = setup({ authenticate: false });
    const res = await request(h.app).get('/api/reports/preview?variant=technical');
    expect(res.status).toBe(401);
  });

  it('rejects an unknown variant', async () => {
    const h = setup();
    const res = await request(h.app)
      .get('/api/reports/preview?variant=nope')
      .set('Cookie', h.cookie);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'invalid_variant' });
  });

  it('renders the reports page', async () => {
    const h = setup();
    const res = await request(h.app).get('/reports').set('Cookie', h.cookie);
    expect(res.status).toBe(200);
    expect(res.text).toContain('报表');
    expect(res.text).toContain('/static/pages/reports.js');
  });
});

describe('reports routes — preview', () => {
  it('renders the stored CPU reading without polling the host', async () => {
    const h = setup({ snapshots: true });
    const res = await request(h.app).get('/api/reports/preview?variant=technical').set('Cookie', h.cookie);
    expect(res.status).toBe(200);
    expect(res.body.text).toContain('gpu-lab');
    expect(res.body.text).toContain('72.3');
  });

  it('returns subject/text/html for each variant', async () => {
    const h = setup();
    for (const variant of ['technical', 'executive', 'weekly']) {
      const res = await request(h.app)
        .get('/api/reports/preview?variant=' + variant)
        .set('Cookie', h.cookie);
      expect(res.status).toBe(200);
      expect(res.body.variant).toBe(variant);
      expect(typeof res.body.subject).toBe('string');
      expect(typeof res.body.text).toBe('string');
      expect(typeof res.body.html).toBe('string');
    }
  });
});

describe('reports routes — send', () => {
  it('sends and records a successful run', async () => {
    const h = setup();
    const res = await request(h.app)
      .post('/api/reports/send')
      .set('Cookie', h.cookie)
      .set('X-CSRF-Token', CSRF_TOKEN)
      .send({ variant: 'technical' });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    const runs = listReportRuns(h.db);
    expect(runs[0]).toMatchObject({ kind: 'daily', variant: 'technical', status: 'sent' });
  });

  it('records a failure and returns 502', async () => {
    const h = setup({ sendImpl: async () => { throw new Error('smtp down'); } });
    const res = await request(h.app)
      .post('/api/reports/send')
      .set('Cookie', h.cookie)
      .set('X-CSRF-Token', CSRF_TOKEN)
      .send({ variant: 'weekly' });
    expect(res.status).toBe(502);
    expect(res.body.error).toBe('send_failed');
    const runs = listReportRuns(h.db);
    expect(runs[0]).toMatchObject({ kind: 'weekly', status: 'error', error: 'smtp down' });
  });

  it('rejects when SMTP is not configured', async () => {
    const h = setup({ smtpReady: false });
    const res = await request(h.app)
      .post('/api/reports/send')
      .set('Cookie', h.cookie)
      .set('X-CSRF-Token', CSRF_TOKEN)
      .send({ variant: 'technical' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('smtp_not_configured');
  });

  it('requires a CSRF token', async () => {
    const h = setup();
    const res = await request(h.app)
      .post('/api/reports/send')
      .set('Cookie', h.cookie)
      .send({ variant: 'technical' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('csrf_failed');
  });

  it('lists history after a send', async () => {
    const h = setup();
    await request(h.app)
      .post('/api/reports/send')
      .set('Cookie', h.cookie)
      .set('X-CSRF-Token', CSRF_TOKEN)
      .send({ variant: 'technical' });
    const res = await request(h.app).get('/api/reports/history').set('Cookie', h.cookie);
    expect(res.status).toBe(200);
    expect(res.body.runs.length).toBe(1);
  });
});


describe('reports routes — subscriptions', () => {
  it('creates, lists, disables and deletes a subscription', async () => {
    const h = setup();
    const created = await request(h.app)
      .post('/api/reports/subscriptions')
      .set('Cookie', h.cookie)
      .set('X-CSRF-Token', CSRF_TOKEN)
      .send({ report_kind: 'weekly', email: 'PI@Example.test' });
    expect(created.status).toBe(201);
    expect(created.body.subscription).toMatchObject({ report_kind: 'weekly', email: 'pi@example.test', enabled: true });

    const listed = await request(h.app)
      .get('/api/reports/subscriptions?kind=weekly')
      .set('Cookie', h.cookie);
    expect(listed.status).toBe(200);
    expect(listed.body.subscriptions).toHaveLength(1);

    const id = created.body.subscription.id as number;
    const updated = await request(h.app)
      .patch(`/api/reports/subscriptions/${id}`)
      .set('Cookie', h.cookie)
      .set('X-CSRF-Token', CSRF_TOKEN)
      .send({ enabled: false });
    expect(updated.status).toBe(200);
    expect(updated.body.subscription.enabled).toBe(false);

    const removed = await request(h.app)
      .delete(`/api/reports/subscriptions/${id}`)
      .set('Cookie', h.cookie)
      .set('X-CSRF-Token', CSRF_TOKEN);
    expect(removed.status).toBe(204);
    expect(listReportSubscriptions(h.db)).toHaveLength(0);
  });

  it('rejects duplicate subscriptions and unknown kinds', async () => {
    const h = setup();
    createReportSubscription(h.db, { reportKind: 'daily', email: 'ops@example.test' });
    const duplicate = await request(h.app)
      .post('/api/reports/subscriptions')
      .set('Cookie', h.cookie)
      .set('X-CSRF-Token', CSRF_TOKEN)
      .send({ report_kind: 'daily', email: 'OPS@example.test' });
    expect(duplicate.status).toBe(409);
    const invalid = await request(h.app)
      .post('/api/reports/subscriptions')
      .set('Cookie', h.cookie)
      .set('X-CSRF-Token', CSRF_TOKEN)
      .send({ report_kind: 'yearly', email: 'ops@example.test' });
    expect(invalid.status).toBe(400);
  });

  it('adds enabled subscriptions to the send recipients', async () => {
    const h = setup();
    createReportSubscription(h.db, { reportKind: 'daily', email: 'pi@example.test' });
    createReportSubscription(h.db, { reportKind: 'weekly', email: 'weekly@example.test' });
    const res = await request(h.app)
      .post('/api/reports/send')
      .set('Cookie', h.cookie)
      .set('X-CSRF-Token', CSRF_TOKEN)
      .send({ variant: 'technical' });
    expect(res.status).toBe(200);
    expect(h.sent[0]?.to).toEqual(['ops@example.com', 'pi@example.test']);
    expect(resolveReportRecipients(h.db, 'weekly', ['ops@example.com'])).toEqual([
      'ops@example.com',
      'weekly@example.test',
    ]);
  });
});
