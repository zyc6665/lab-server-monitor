import { afterEach, describe, expect, it } from 'vitest';

import type { AppConfig, HostConfig } from '../../src/config/config';
import type { AlertEvent } from '../../src/alerts/rules';
import { saveSection } from '../../src/config/service';
import { emptyHostMetrics, type HostCheckResult, type HostReport } from '../../src/collect/types';
import {
  collectHostsNow,
  type DiskPollAlertEngine,
  type SchedulerWiringDeps,
} from '../../src/runtime/wiring';
import { cleanupStorageTests, freshDb, type TestDb } from '../storage-helpers';

afterEach(() => cleanupStorageTests());

function host(name = 'gpu-01', overrides: Partial<HostConfig> = {}): HostConfig {
  return {
    name,
    host: '10.0.0.1',
    port: 22,
    username: 'root',
    auth: { type: 'password', password: 'pw' },
    tags: [],
    disk_mounts: ['/'],
    group: 'lab',
    owner: '',
    location: '',
    notes: '',
    checks: [],
    allow_user_write: false,
    ...overrides,
  };
}

function config(servers: HostConfig[]): AppConfig {
  return {
    dbPath: ':memory:',
    host: '127.0.0.1',
    port: 0,
    dataDir: '/tmp/sm-collect-alerts',
    servers,
    appVersion: 'test',
  };
}

function report(
  name: string,
  options: {
    success?: boolean;
    cpu?: number | null;
    checks?: HostCheckResult[];
    collectedAt?: string;
    durationMs?: number;
  } = {},
): HostReport {
  const metrics = emptyHostMetrics();
  metrics.cpuUsagePercent = options.cpu ?? 10;
  metrics.collectedAt = options.collectedAt ?? new Date().toISOString();
  metrics.diskUsage = [];
  return {
    hostName: name,
    host: '10.0.0.1',
    success: options.success ?? true,
    metrics: options.success === false ? (null as unknown as typeof metrics) : metrics,
    errors: [],
    checks: options.checks ?? [],
    users: [],
    stageTimings: [{ stage: 'test', ms: options.durationMs ?? 5, ok: true }],
  };
}

function spyEngine(): {
  engine: DiskPollAlertEngine;
  events: AlertEvent[];
  resolved: Array<{ host: string; fps: readonly string[]; category?: string }>;
  closed: Array<{ host: string; category: string }>;
} {
  const events: AlertEvent[] = [];
  const resolved: Array<{ host: string; fps: readonly string[]; category?: string }> = [];
  const closed: Array<{ host: string; category: string }> = [];
  const engine: DiskPollAlertEngine = {
    process: async (batch) => {
      events.push(...batch);
      return batch;
    },
    resolve_missing: async (hostName, fps, options) => {
      resolved.push({ host: hostName, fps, category: options?.category });
      return [];
    },
    resolve: async (hostName, category) => {
      closed.push({ host: hostName, category });
      return [];
    },
  };
  return { engine, events, resolved, closed };
}

async function seedAlerts(
  db: TestDb,
  overrides: Record<string, unknown> = {},
): Promise<void> {
  saveSection(db, 'alerts', {
    enabled: true,
    consecutive_periods: 1,
    offline_failures: 2,
    notify_on_recovery: true,
    thresholds: { cpu_percent: 90, memory_percent: 90, disk_percent: 90 },
    ...overrides,
  });
}

describe('collect cycle alert wiring', () => {
  it('evaluates system events and resolves missing fingerprints on success', async () => {
    const db = freshDb().db;
    await seedAlerts(db);
    const spy = spyEngine();
    const deps: SchedulerWiringDeps = {
      collectAllHosts: async () => [report('gpu-01', { cpu: 95 })],
      alertEngine: spy.engine,
    };

    await collectHostsNow(db, config([host()]), null, deps);

    expect(spy.events.map((event) => event.fingerprint)).toContain('system:gpu-01:cpu');
    expect(spy.resolved).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ host: 'gpu-01', category: 'system' }),
        expect.objectContaining({ host: 'gpu-01', category: 'availability' }),
      ]),
    );
    expect(spy.closed.map((entry) => entry.category)).toEqual(
      expect.arrayContaining(['offline', 'stale']),
    );
  });

  it('publishes collection and alert events for SSE clients', async () => {
    const db = freshDb().db;
    await seedAlerts(db);
    const spy = spyEngine();
    const published: Array<Record<string, unknown>> = [];
    const deps: SchedulerWiringDeps = {
      collectAllHosts: async () => [report('gpu-01', { cpu: 95, durationMs: 123 })],
      alertEngine: spy.engine,
      events: { publish: (event) => published.push(event as Record<string, unknown>) },
    };

    await collectHostsNow(db, config([host()]), null, deps);

    expect(published).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'collection',
          host: 'gpu-01',
          ok: true,
          duration_ms: 123,
        }),
        expect.objectContaining({
          type: 'collection',
          scope: 'cycle',
          hosts: 1,
          failed: 0,
        }),
        expect.objectContaining({
          type: 'alert',
          host: 'gpu-01',
          category: 'system',
          fingerprint: 'system:gpu-01:cpu',
        }),
      ]),
    );
  });

  it('honours per-host threshold overrides', async () => {
    const db = freshDb().db;
    await seedAlerts(db, { thresholds: { cpu_percent: 90 } });
    const spy = spyEngine();
    const deps: SchedulerWiringDeps = {
      collectAllHosts: async () => [report('gpu-01', { cpu: 60 })],
      alertEngine: spy.engine,
    };

    await collectHostsNow(
      db,
      config([host('gpu-01', { alert_rules: { cpu_percent: 50 } })]),
      null,
      deps,
    );

    expect(spy.events.map((event) => event.fingerprint)).toContain('system:gpu-01:cpu');
  });

  it('emits availability alerts for failed checks only', async () => {
    const db = freshDb().db;
    await seedAlerts(db);
    const spy = spyEngine();
    const deps: SchedulerWiringDeps = {
      collectAllHosts: async () => [
        report('gpu-01', {
          checks: [
            { name: 'API', type: 'tcp', target: '8000', status: 'failed', message: 'refused' },
            { name: 'SSH', type: 'tcp', target: '22', status: 'ok', message: '' },
          ] as HostCheckResult[],
        }),
      ],
      alertEngine: spy.engine,
    };

    await collectHostsNow(db, config([host()]), null, deps);

    expect(spy.events.map((event) => event.fingerprint)).toEqual([
      'availability:gpu-01:api',
    ]);
  });

  it('emits offline after consecutive failures and stale from the last success', async () => {
    const db = freshDb().db;
    await seedAlerts(db);
    const oldSuccess = new Date(Date.now() - 3_600_000).toISOString();
    const spy = spyEngine();
    const deps: SchedulerWiringDeps = {
      collectAllHosts: async () => [report('gpu-01', { collectedAt: oldSuccess })],
      alertEngine: spy.engine,
    };
    await collectHostsNow(db, config([host()]), null, deps);

    const failing: SchedulerWiringDeps = {
      collectAllHosts: async () => [report('gpu-01', { success: false })],
      alertEngine: spy.engine,
    };
    await collectHostsNow(db, config([host()]), null, failing);
    spy.events.length = 0;
    await collectHostsNow(db, config([host()]), null, failing);

    const fingerprints = spy.events.map((event) => event.fingerprint);
    expect(fingerprints).toContain('offline:gpu-01');
    expect(fingerprints).toContain('stale:gpu-01');
  });
});
