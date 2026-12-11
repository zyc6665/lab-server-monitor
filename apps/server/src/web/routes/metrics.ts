/**
 * Prometheus text exposition (`GET /metrics`).
 *
 * Disabled by default. When enabled it requires either a matching bearer token
 * (`Authorization: Bearer <token>` or `?token=`) or a loopback request, so an
 * unauthenticated scraper cannot read host names exposed on a LAN.
 */
import type { Express, Request } from 'express';
import { timingSafeEqual } from 'node:crypto';

import type { AppConfig } from '../../config/config';
import { buildOverview } from './overview';
import type { TaskRunStats } from '../../storage/task-runs';
import type { QueryMetric } from '../../storage/query-metrics';
import { ENDPOINTS } from './registry';

type SqliteDatabase = import('better-sqlite3').Database;

export interface MetricsSettings {
  enabled: boolean;
  token: string;
}

export interface MetricsRouteDeps {
  db: SqliteDatabase;
  config: AppConfig;
  settings: () => MetricsSettings;
  /** Last task-run aggregates (optional; omitted in health-only deployments). */
  taskStats?: () => Record<string, TaskRunStats>;
  /** Last collection duration per host, in milliseconds. */
  collectDurations?: () => Record<string, number>;
  /** Timings for known-expensive storage queries. */
  queryMetrics?: () => QueryMetric[];
}

function loopback(req: Request): boolean {
  const raw = req.socket?.remoteAddress || req.ip || '';
  const normalized = raw.startsWith('::ffff:') ? raw.slice(7) : raw;
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost';
}

function tokenMatches(expected: string, actual: string): boolean {
  if (expected.length === 0 || actual.length === 0) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(actual);
  return a.length === b.length && timingSafeEqual(a, b);
}

function metric(name: string, help: string, type: string, lines: string[]): string {
  return `# HELP ${name} ${help}\n# TYPE ${name} ${type}\n${lines.join('\n')}\n`;
}

function label(value: string): string {
  return JSON.stringify(String(value));
}

export function registerMetricsRoutes(app: Express, deps: MetricsRouteDeps): void {
  app.get(ENDPOINTS.metrics, (req, res) => {
    const settings = deps.settings();
    if (!settings.enabled) {
      res.status(404).json({ error: 'metrics_disabled' });
      return;
    }
    const header = req.get('authorization') || '';
    const bearer = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    const queryToken = typeof req.query.token === 'string' ? req.query.token : '';
    const supplied = bearer || queryToken;
    if (!loopback(req) && !tokenMatches(settings.token, supplied)) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }

    const overview = buildOverview(deps.db, deps.config, { includeCapacity: false });
    const hosts = overview.hosts as Array<Record<string, unknown>>;
    const summary = overview.summary as Record<string, unknown>;
    const lines: string[] = [];
    lines.push('# HELP servermonitor_up Always 1 while the exporter responds');
    lines.push('# TYPE servermonitor_up gauge');
    lines.push('servermonitor_up 1');
    lines.push(metric('servermonitor_hosts_total', 'Configured hosts.', 'gauge', [
      `servermonitor_hosts_total ${hosts.length}`,
    ]));
    lines.push(metric('servermonitor_hosts_online', 'Hosts currently online.', 'gauge', [
      `servermonitor_hosts_online ${Number(summary.online) || 0}`,
    ]));
    lines.push(metric('servermonitor_alerts_active', 'Active alerts.', 'gauge', [
      `servermonitor_alerts_active ${Number(summary.active_alerts) || 0}`,
    ]));

    const gauges: Array<[string, string, string]> = [
      ['cpu_percent', 'servermonitor_host_cpu_percent', 'CPU usage percent.'],
      ['memory_percent', 'servermonitor_host_memory_percent', 'Memory usage percent.'],
      ['disk_percent', 'servermonitor_host_disk_percent', 'Root filesystem usage percent.'],
      ['gpu_util', 'servermonitor_host_gpu_util_percent', 'GPU utilization percent.'],
      ['load_1', 'servermonitor_host_load1', 'One-minute load average.'],
    ];
    for (const [key, name, help] of gauges) {
      const rows: string[] = [];
      for (const host of hosts) {
        const value = Number(host[key]);
        if (!Number.isFinite(value)) continue;
        rows.push(`${name}{host=${label(String(host.name ?? host.host_name ?? ''))}} ${value}`);
      }
      if (rows.length > 0) lines.push(metric(name, help, 'gauge', rows));
    }
    const taskStats = deps.taskStats?.() ?? {};
    const runLines: string[] = [];
    const failureLines: string[] = [];
    const durationLines: string[] = [];
    for (const [task, stats] of Object.entries(taskStats).sort(([a], [b]) => a.localeCompare(b))) {
      const name = label(task);
      runLines.push(`servermonitor_task_runs_total{task=${name}} ${stats.run_count}`);
      failureLines.push(`servermonitor_task_failures_total{task=${name}} ${stats.failure_count}`);
      if (stats.last_duration_ms !== null) {
        durationLines.push(`servermonitor_task_last_duration_ms{task=${name}} ${stats.last_duration_ms}`);
      }
    }
    if (runLines.length > 0) {
      lines.push(metric('servermonitor_task_runs_total', 'Recorded task runs in the recent window.', 'counter', runLines));
      lines.push(metric('servermonitor_task_failures_total', 'Failed task runs in the recent window.', 'counter', failureLines));
    }
    if (durationLines.length > 0) {
      lines.push(metric('servermonitor_task_last_duration_ms', 'Duration of the most recent task run.', 'gauge', durationLines));
    }

    const collectDurations = deps.collectDurations?.() ?? {};
    const queryMetrics = deps.queryMetrics?.() ?? [];
    const slowLines: string[] = [];
    const queryLastLines: string[] = [];
    const queryMaxLines: string[] = [];
    for (const metric of queryMetrics) {
      const name = label(metric.query);
      if (metric.slow_count > 0) {
        slowLines.push(`servermonitor_query_slow_total{query=${name}} ${metric.slow_count}`);
      }
      queryLastLines.push(`servermonitor_query_last_duration_ms{query=${name}} ${metric.last_ms}`);
      queryMaxLines.push(`servermonitor_query_max_duration_ms{query=${name}} ${metric.max_ms}`);
    }
    if (queryMetrics.length > 0) {
      lines.push(metric('servermonitor_query_last_duration_ms', 'Duration of the most recent query.', 'gauge', queryLastLines));
      lines.push(metric('servermonitor_query_max_duration_ms', 'Maximum observed query duration.', 'gauge', queryMaxLines));
    }
    if (slowLines.length > 0) {
      lines.push(metric('servermonitor_query_slow_total', 'Queries slower than 100 ms.', 'counter', slowLines));
    }

    const collectLines = Object.entries(collectDurations)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([host, duration]) => `servermonitor_collect_duration_ms{host=${label(host)}} ${duration}`);
    if (collectLines.length > 0) {
      lines.push(metric('servermonitor_collect_duration_ms', 'Most recent collection duration per host.', 'gauge', collectLines));
    }

    res.type('text/plain; version=0.0.4; charset=utf-8').send(lines.join(''));
  });
}
