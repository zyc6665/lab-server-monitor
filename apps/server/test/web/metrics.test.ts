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

function build(
  enabled: boolean,
  token = '',
  extra: {
    taskStats?: () => Record<string, never>;
    collectDurations?: () => Record<string, number>;
    queryMetrics?: () => Array<{ query: string; count: number; slow_count: number; total_ms: number; max_ms: number; last_ms: number }>;
  } = {},
) {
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
      ...extra,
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

  it('exports task and collection duration metrics when supplied', async () => {
    const res = await request(
      build(true, '', {
        taskStats: () => ({
          collect: {
            task: 'collect',
            run_count: 12,
            failure_count: 1,
            last_duration_ms: 2400,
            last_ok: true,
            last_error: null,
            last_started_at: '2026-01-01T00:00:00.000000+00:00',
            last_finished_at: '2026-01-01T00:00:02.400000+00:00',
          },
        }),
        collectDurations: () => ({ 'alpha-host': 1800 }),
        queryMetrics: () => [
          { query: 'user_usage_deltas', count: 3, slow_count: 1, total_ms: 420, max_ms: 260.5, last_ms: 120 },
        ],
      }),
    ).get('/metrics');
    expect(res.status).toBe(200);
    expect(res.text).toContain('servermonitor_task_runs_total{task="collect"} 12');
    expect(res.text).toContain('servermonitor_task_failures_total{task="collect"} 1');
    expect(res.text).toContain('servermonitor_task_last_duration_ms{task="collect"} 2400');
    expect(res.text).toContain('servermonitor_collect_duration_ms{host="alpha-host"} 1800');
    expect(res.text).toContain('servermonitor_query_slow_total{query="user_usage_deltas"} 1');
    expect(res.text).toContain('servermonitor_query_last_duration_ms{query="user_usage_deltas"} 120');
    expect(res.text).toContain('servermonitor_query_max_duration_ms{query="user_usage_deltas"} 260.5');
  });
});
