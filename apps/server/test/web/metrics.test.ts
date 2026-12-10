import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/storage/dpapi', () => ({
  dpapiAvailable: () => true,
  protect: (buffer: Buffer) => Buffer.from(buffer),
  unprotect: (buffer: Buffer) => Buffer.from(buffer),
  DpapiUnavailableError: class DpapiUnavailableError extends Error {},
}));

import type { AppConfig } from '../../src/config/config';
import { createWebApp } from '../../src/web/app';
import { registerMetricsRoutes } from '../../src/web/routes/metrics';
import { setAdminPassword } from '../../src/web/routes/auth';
import { cleanupStorageTests, freshDb } from '../storage-helpers';

afterEach(cleanupStorageTests);

const CONFIG: AppConfig = {
  dbPath: '/tmp/metrics.db',
  host: '127.0.0.1',
  port: 8080,
  dataDir: '',
  logDir: '',
  servers: [],
  appVersion: 'test',
};

function build(enabled: boolean, token = '') {
  const { db } = freshDb();
  setAdminPassword(db, { current: null, newPassword: 'password123', username: 'admin' });
  const app = createWebApp({
    db,
    config: CONFIG,
    mountStatic: false,
    registerRoutes: (instance) => registerMetricsRoutes(instance, {
      db,
      config: CONFIG,
      settings: () => ({ enabled, token }),
    }),
  });
  return app;
}

describe('Prometheus metrics', () => {
  it('is hidden when disabled', async () => {
    const res = await request(build(false)).get('/metrics');
    expect(res.status).toBe(404);
  });

  it('exports text metrics without a session', async () => {
    const res = await request(build(true)).get('/metrics');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/plain');
    expect(res.text).toContain('servermonitor_up 1');
    expect(res.text).toContain('servermonitor_hosts_total');
    expect(res.text).toContain('servermonitor_alerts_active');
  });
});
