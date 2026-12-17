/**
 * Scheduler wiring — Task 10 of the P4 scheduler/alerts/notify plan
 * (`docs/superpowers/plans/2026-11-25-p4-scheduler-alerts-notify-plan.md`).
 *
 * This module assembles the concrete {@link ScheduledTask}s the runtime
 * scheduler should run and, when a database + config are available, starts the
 * background {@link Scheduler} loop. It is the TypeScript analogue of
 * `servermanage/app.py::ServerMonitor._build_tasks` / `start` / `stop`
 * (`app.py:1094-1176`).
 *
 * Tasks registered (matching Task 10's interface):
 * - `collect` — interval `monitoring.poll_interval_seconds`; runs the P3
 *   `collectAllHosts` collection cycle and persists the resulting host reports
 *   through the P1 storage layer (`persistHostReports`, `saveHostSnapshot`,
 *   `saveHostCheckResults`). All collaborators are injectable through
 *   {@link SchedulerWiringDeps} so tests never touch SSH or the real clock.
 * - `daily-report` / `weekly-report` — calendar tasks driven by
 *   `report.daily_time` and `report.weekly.{time,weekday}`. They run the P5
 *   report pipeline: assemble (`report/assemble.ts`), render
 *   (`report/render.ts`), and email (`alerts/mailer.ts`). All three
 *   collaborators are injectable via {@link SchedulerWiringDeps}.
 * - `prune` — hourly (3600 s, mirroring the oracle `retention_cleanup`
 *   cadence) retention + log cleanup: `pruneRetention` from
 *   `storage/runtime.ts` and `cleanupLogs` from `runtime/maintenance.ts`.
 *
 * The oracle additionally registers `disk_poll` and `user_scan`; P5 Task 11b
 * wires those here as the `disk-poll` and `user-scan` tasks (see
 * {@link buildDiskPollTask} / {@link buildUserScanTask}). `disk-poll` always
 * runs (it self-skips when `disk_health.enabled` is false); `user-scan` is only
 * registered when at least one host opts into user monitoring, matching
 * `ServerMonitor._build_tasks`.
 */
import { mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { AppConfig, HostConfig } from '../config/config';
import { loadEffectiveSettings, type Settings } from '../config/service';
import { loadAppSettings } from '../storage/settings';
import {
  collectAllHosts as defaultCollectAllHosts,
  hostToSshConnectConfig,
  type CollectAllOptions,
  type CollectorConfig,
  type CollectorRunner,
  type RunHostChecks as CollectorRunHostChecks,
} from '../collect/collectors';
import { SshClient } from '../collect/ssh-client';
import { RunnerPool, hostConnectionKey } from '../collect/runner-pool';
import {
  hottestTemperatureC,
  type HostCheckResult,
  type HostMetrics,
  type HostReport,
} from '../collect/types';
import {
  runHostChecks as defaultAvailabilityRunHostChecks,
  type CheckRunner,
} from './availability';
import { cleanupLogs as defaultCleanupLogs, directorySize as defaultDirectorySize, type CleanupResult } from './maintenance';
import { backupDatabase as defaultBackupDatabase } from '../storage/runtime';
import { closeInterruptedRuns } from '../storage/task-runs';
import { pruneStorageSamples, recordStorageSample } from '../storage/storage-samples';
import { Scheduler, type CalendarSpec, type ScheduledTask } from './scheduler';
import type { EventBusLike } from './event-bus';
import { captureEvidence } from './live-stats';
import { collectionCommitted } from './collection-revision';
import { hasReportRunSince, recordReportRun } from '../storage/report-runs';
import {
  getLastSuccessAt,
  persistHostReports,
  saveHostCheckResults,
  saveHostSnapshot,
  saveHostSnapshots,
  type HostCheckResultInput,
  type HostMetricsInput,
  type HostReportInput,
  type PersistHostReportsOptions,
} from '../storage/hosts';
import {
  pruneRetention as defaultPruneRetention,
  type RetentionConfig,
  type RetentionCounts,
} from '../storage/runtime';
import {
  buildDailyReport,
  DEFAULT_BUSY_THRESHOLD,
  DEFAULT_IDLE_THRESHOLD,
  DEFAULT_WEEKLY_SUBJECT_PREFIX,
  generateWeeklyReport,
  type WeeklyReportConfigLike,
} from '../report/assemble';
import {
  renderReport as defaultRenderReport,
  type ReportVariant,
} from '../report/render';
import type { DailyReport, RenderedReport, WeeklyReport } from '../report/model';
import {
  buildMessage,
  sendReport as defaultSendReport,
  type MailMessage,
  type SendReportOptions,
  type SmtpConfig,
} from '../alerts/mailer';
import { resolveReportRecipients } from '../storage/report-subscriptions';
import { readSecretText } from '../config/admin';
import { SECRET_SMTP_PASSWORD, SECRET_WEBHOOK_URL } from '../config/secrets';
import {
  collectDiskHealth as defaultCollectDiskHealth,
  type CollectDiskHealthOptions,
  type DiskHealthCollectConfig,
  type DiskHealthRunner,
} from '../disk/collect';
import { diskReportFromSnapshot, type DiskHealthReport } from '../disk/report';
import {
  getDiskHealth,
  pruneDiskHealth as defaultPruneDiskHealth,
  saveDiskHealth as defaultSaveDiskHealth,
} from '../storage/disk';
import {
  DEFAULT_ALERT_THRESHOLDS,
  DEFAULT_OFFLINE_FAILURES,
  evaluateDiskAlerts as defaultEvaluateDiskAlerts,
  effectiveThresholds,
  evaluateAvailabilityAlerts,
  evaluateCapacityAlerts,
  evaluateOfflineAlerts,
  evaluateStaleAlerts,
  evaluateSystemAlerts,
  type AlertEvent,
  type AlertThresholds,
} from '../alerts/rules';
import { SilenceRegistry } from '../alerts/silence';
import {
  isUserMonitoringEnabled,
  runUserScan as defaultRunUserScan,
  type RunUserScanOptions,
  type ScanSummary,
} from '../users/collection';
import { getCollectionStatusRegistry } from './collection-status';

type SqliteDatabase = import('better-sqlite3').Database;

/** Consecutive collection failures per db/host (survives scheduler cycles). */
const collectFailureCounts = new WeakMap<SqliteDatabase, Map<string, number>>();
const collectorPools = new WeakMap<SqliteDatabase, RunnerPool<HostConfig>>();

/**
 * The pool survives collection cycles for one database handle, so each host
 * authenticates once and subsequent polls reuse the SSH socket. The factory
 * reads the current SSH settings on every new connection, so policy changes
 * affect reconnects rather than the old live socket.
 */
function getCollectorPool(db: SqliteDatabase): RunnerPool<HostConfig> {
  let pool = collectorPools.get(db);
  if (!pool) {
    pool = new RunnerPool<HostConfig>({
      key: hostConnectionKey,
      factory: (host, connectTimeout) => {
        const ssh = section(loadEffectiveSettings(db), 'ssh');
        const policy = readString(ssh, 'host_key_policy', '') || undefined;
        return new SshClient(hostToSshConnectConfig(host, connectTimeout, policy));
      },
    });
    collectorPools.set(db, pool);
  }
  return pool;
}

function bumpCollectionFailure(db: SqliteDatabase, hostName: string, failed: boolean): number {
  let counts = collectFailureCounts.get(db);
  if (!counts) {
    counts = new Map<string, number>();
    collectFailureCounts.set(db, counts);
  }
  if (!failed) {
    counts.delete(hostName);
    return 0;
  }
  const next = (counts.get(hostName) ?? 0) + 1;
  counts.set(hostName, next);
  return next;
}

/** Reads the global alert thresholds from the `alerts.thresholds` section. */
function readGlobalThresholds(alerts: Record<string, unknown>): AlertThresholds {
  const thresholds = asSection(alerts['thresholds']);
  return {
    cpu_percent: readNumber(thresholds, 'cpu_percent') ?? DEFAULT_ALERT_THRESHOLDS.cpu_percent,
    memory_percent:
      readNumber(thresholds, 'memory_percent') ?? DEFAULT_ALERT_THRESHOLDS.memory_percent,
    disk_percent:
      readNumber(thresholds, 'disk_percent') ?? DEFAULT_ALERT_THRESHOLDS.disk_percent,
    gpu_memory_percent:
      readNumber(thresholds, 'gpu_memory_percent')
      ?? DEFAULT_ALERT_THRESHOLDS.gpu_memory_percent,
    disk_temperature_c:
      readNumber(thresholds, 'disk_temperature_c')
      ?? DEFAULT_ALERT_THRESHOLDS.disk_temperature_c,
  };
}

// ---------------------------------------------------------------------------
// Dependency-injection surface
// ---------------------------------------------------------------------------

/** Persists a batch of already-snake_cased host reports (defaults to storage). */
export type PersistReportsFn = (
  db: SqliteDatabase,
  reports: readonly HostReportInput[],
  options: PersistHostReportsOptions,
) => void;

/** Log-cleanup signature accepted by the `prune` task. */
export type CleanupLogsFn = (
  logDir: string,
  retentionHours?: number,
  now?: Date | null,
) => CleanupResult;

/** Renders a report to subject/text/html (`report/render.ts` `renderReport`). */
export type RenderReportFn = (
  report: DailyReport | WeeklyReport,
  variant: ReportVariant,
) => RenderedReport;

/** Delivers a rendered message (`alerts/mailer.ts` `sendReport`). */
export type SendReportFn = (
  smtp: SmtpConfig,
  message: MailMessage,
  options?: SendReportOptions,
) => Promise<void>;

/**
 * Optional collaborators for {@link buildScheduledTasks}. Every field defaults
 * to the real implementation; tests override the ones that would otherwise
 * touch SSH, the wall clock, or the filesystem.
 */
export interface SchedulerWiringDeps {
  /** Replacement for P3 `collectAllHosts` (tests stub out SSH entirely). */
  collectAllHosts?: (config: CollectorConfig, opts: CollectAllOptions) => Promise<HostReport[]>;
  /** Replacement for the storage persistence step of `collect`. */
  persistReports?: PersistReportsFn;
  /** Replacement for the P3 availability `runHostChecks` used during collect. */
  runHostChecks?: CollectorRunHostChecks;
  /** Replacement for `storage/runtime.ts` `pruneRetention`. */
  pruneRetention?: (
    db: SqliteDatabase,
    config: RetentionConfig | { app?: RetentionConfig },
    opts?: { now?: Date | string | null },
  ) => RetentionCounts;
  /** Replacement for `runtime/maintenance.ts` `cleanupLogs`. */
  cleanupLogs?: CleanupLogsFn;
  /** Replacement for `report/render.ts` `renderReport` (report tasks). */
  renderReport?: RenderReportFn;
  /** Replacement for `alerts/mailer.ts` `sendReport` (report tasks). */
  sendReport?: SendReportFn;
  /** Replacement for `maintenance.directorySize` (tests stub the filesystem). */
  directorySize?: (target: string) => number;
  /** Replacement for `storage/runtime.ts` `backupDatabase`. */
  backupDatabase?: (db: SqliteDatabase, target: string) => Promise<void>;
  /** Injectable clock (defaults to `() => new Date()`); used by `prune` + reports. */
  now?: () => Date;
  /** Replacement for the P5 `disk/collect.ts` `collectDiskHealth`. */
  collectDisk?: typeof defaultCollectDiskHealth;
  /** Builds an SSH-backed disk runner for one host (tests inject fake runners). */
  createDiskRunner?: (host: HostConfig) => DiskHealthRunner;
  /** Replacement for `storage/disk.ts` `saveDiskHealth`. */
  saveDisk?: (db: SqliteDatabase, report: DiskHealthReport) => void;
  /** Replacement for `alerts/rules.ts` `evaluateDiskAlerts`. */
  evaluateDisk?: (report: DiskHealthReport) => AlertEvent[];
  /** Replacement for `storage/disk.ts` `pruneDiskHealth`. */
  pruneDisk?: (
    db: SqliteDatabase,
    retentionDays?: number,
    maxBatchesPerHost?: number,
  ) => unknown;
  /** Alert engine used by `disk-poll` (defaults to a real `AlertEngine`). */
  diskAlertEngine?: DiskPollAlertEngine | null;
  /**
   * Shared alert engine used by every task that evaluates alerts (collect,
   * disk-poll, user-scan, capacity). Injected once by `buildScheduledTasks` so
   * streaks, silences and cooldown state are shared across cycles.
   */
  alertEngine?: DiskPollAlertEngine | null;
  /** Replacement for the P5 `users/collection.ts` `runUserScan`. */
  runUserScan?: (options: RunUserScanOptions) => Promise<ScanSummary>;
  /** Replacement for the SLA escalation sweep (tests record invocations). */
  escalateAlerts?: (db: SqliteDatabase, settings: Settings, now: Date) => Promise<number>;
  /** Replacement for the automatic notification retry sweep. */
  runDeliveryRetries?: (
    db: SqliteDatabase,
    settings: Settings,
    now: Date,
  ) => Promise<import('../alerts/delivery-retry').DeliveryRetryResult>;
  /** Replacement for `collect/capacity.ts` `buildCapacityForecasts`. */
  capacityForecasts?: (
    db: SqliteDatabase,
    config: AppConfig,
    settings: Settings,
    now: Date,
  ) => Promise<import('../collect/capacity').HostCapacityForecast[]>;
  /** Inventory collector; defaults to one `nvidia-smi` query per host. */
  inventoryCollect?: (db: SqliteDatabase, config: AppConfig, settings: Settings, now: Date) => Promise<number>;
  /** Optional server event bus (task/collection hints for SSE clients). */
  events?: EventBusLike;
}

/**
 * Minimal alert-engine surface used by the `disk-poll` task: enough to deliver
 * disk events and account for recovered alerts. The production default is an
 * `alerts/engine.ts` `AlertEngine`; tests inject a fake.
 */
export interface DiskPollAlertEngine {
  process(events: AlertEvent[]): Promise<readonly AlertEvent[]> | readonly AlertEvent[];
  resolve_missing?(
    hostName: string,
    fingerprints: readonly string[],
    options?: { category?: string; notify?: boolean },
  ): unknown | Promise<unknown>;
  /** Close every open alert in one category for a host (collect recovery). */
  resolve?(
    hostName: string,
    category: string,
    options?: { notify?: boolean },
  ): unknown | Promise<unknown>;
}

/** Options for {@link buildScheduledTasks}. */
export interface BuildScheduledTasksOptions {
  db: SqliteDatabase;
  config: AppConfig;
  deps?: SchedulerWiringDeps;
}

/** Options for {@link startSchedulerIfConfigured}. */
export interface StartSchedulerOptions {
  db?: SqliteDatabase | null;
  config?: AppConfig | null;
  deps?: SchedulerWiringDeps;
}

/** Handle returned by {@link startSchedulerIfConfigured}. */
export interface SchedulerHandle {
  scheduler: Scheduler;
  /** Idempotent — safe to call more than once (e.g. from `close()`). */
  stop: () => void;
}

// ---------------------------------------------------------------------------
// Settings helpers (sections are `Record<string, unknown>` at this layer)
// ---------------------------------------------------------------------------

function asSection(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function section(settings: Settings, name: string): Record<string, unknown> {
  return asSection(settings[name]);
}

function readString(obj: Record<string, unknown>, key: string, fallback: string): string {
  const value = obj[key];
  return typeof value === 'string' ? value : fallback;
}

function readNumber(obj: Record<string, unknown>, key: string): number | undefined {
  const value = obj[key];
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return undefined;
}

function readBoolean(obj: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = obj[key];
  return typeof value === 'boolean' ? value : fallback;
}

function readStringArray(obj: Record<string, unknown>, key: string): string[] {
  const value = obj[key];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

// ---------------------------------------------------------------------------
// Collect: config assembly + camelCase -> snake_case adaptation
// ---------------------------------------------------------------------------

/** Builds the P3 `CollectorConfig` from the app config + effective settings. */
export function buildCollectorConfig(
  config: AppConfig,
  settings: Settings,
): CollectorConfig {
  const ssh = section(settings, 'ssh');
  const monitoring = section(settings, 'monitoring');
  const hostKeyPolicy = readString(ssh, 'host_key_policy', '');
  return {
    servers: config.servers,
    ssh: {
      connect_timeout: readNumber(ssh, 'connect_timeout') ?? 10,
      command_timeout: readNumber(ssh, 'command_timeout') ?? 20,
      ...(hostKeyPolicy !== '' ? { host_key_policy: hostKeyPolicy } : {}),
    },
    app: { concurrency: readNumber(monitoring, 'concurrency') ?? null },
    monitoring: {
      stage_retries: readNumber(monitoring, 'stage_retries') ?? 1,
      batch_commands: readBoolean(monitoring, 'batch_commands', true),
    },
  };
}

/**
 * Adapts the P3 availability checker `(host, checks, runner, options)` to the
 * P3 collector hook `(host, runner, checks, commandTimeout)`. The collector's
 * runner is structurally a {@link CheckRunner} (`run(command, timeoutMs)`).
 */
function collectorRunHostChecks(
  host: Parameters<CollectorRunHostChecks>[0],
  runner: CollectorRunner,
  checks: Parameters<CollectorRunHostChecks>[2],
  commandTimeout: number,
): ReturnType<CollectorRunHostChecks> {
  const checkRunner: CheckRunner = {
    run: (command, timeoutMs) => runner.run(command, timeoutMs),
    ...(runner.close ? { close: () => runner.close?.() } : {}),
  };
  return defaultAvailabilityRunHostChecks(host, checks, checkRunner, {
    timeoutMs: commandTimeout,
  });
}

function toStorageCheck(result: HostCheckResult): HostCheckResultInput {
  return {
    name: result.name,
    type: result.type,
    target: result.target,
    status: result.status,
    message: result.message,
    latency_ms: result.latencyMs,
    checked_at: result.checkedAt,
  };
}

function toStorageMetrics(metrics: HostMetrics): HostMetricsInput {
  // Tolerate malformed/legacy shapes (e.g. a dict instead of a list) so a bad
  // field never aborts a whole collection write.
  const rows = <T>(value: T[] | null | undefined): T[] => (Array.isArray(value) ? value : []);
  return {
    collected_at: metrics.collectedAt,
    cpu_core_count: metrics.cpuCoreCount,
    cpu_usage_percent: metrics.cpuUsagePercent,
    memory: metrics.memory
      ? { used_mb: metrics.memory.usedMb, total_mb: metrics.memory.totalMb }
      : null,
    load_average: metrics.loadAverage
      ? {
          load_1: metrics.loadAverage.load1,
          load_5: metrics.loadAverage.load5,
          load_15: metrics.loadAverage.load15,
        }
      : null,
    disk_usage: (metrics.diskUsage ?? []).map((row) => ({
      filesystem: row.filesystem,
      size: row.size,
      used: row.used,
      available: row.available,
      percent: row.percent,
      mountpoint: row.mountpoint,
    })),
    gpu_summary_quality: metrics.gpuSummaryQuality,
    gpu_summary: rows(metrics.gpuSummary).map((row) => ({
      index: row.index,
      name: row.name,
      utilization_percent: row.utilizationPercent,
      temperature_c: row.temperatureC,
      memory_used_mb: row.memoryUsedMb,
      memory_total_mb: row.memoryTotalMb,
    })),
    gpu_processes: rows(metrics.gpuProcesses).map((row) => ({
      index: row.index,
      pid: row.pid,
      username: row.username,
      memory_used_mb: row.memoryUsedMb,
      command: row.command,
    })),
    total_processes: metrics.totalProcesses,
    process_counts_by_user: rows(metrics.processCountsByUser).map((row) => ({
      username: row.username,
      count: row.count,
      container_id: row.containerId,
      container_name: row.containerName,
    })),
    top_cpu_processes: rows(metrics.topCpuProcesses).map((row) => ({
      username: row.username,
      pid: row.pid,
      cpu_percent: row.cpuPercent,
      mem_percent: row.memPercent,
      elapsed: row.elapsed,
      command: row.command,
      container_id: row.containerId,
      container_name: row.containerName,
    })),
    top_memory_processes: rows(metrics.topMemoryProcesses).map((row) => ({
      username: row.username,
      pid: row.pid,
      cpu_percent: row.cpuPercent,
      mem_percent: row.memPercent,
      elapsed: row.elapsed,
      command: row.command,
      container_id: row.containerId,
      container_name: row.containerName,
    })),
    logged_in_users: rows(metrics.loggedInUsers).map((user) => ({
      username: user.username,
      terminal: user.terminal,
      login_at: user.loginAt,
      remote_host: user.remoteHost,
    })),
    net_rx_bytes: metrics.netRxBytes,
    net_tx_bytes: metrics.netTxBytes,
    thermal_zones: (metrics.thermalZones ?? []).map((zone) => ({ celsius: zone.celsius })),
    hottest_temperature_c: hottestTemperatureC(metrics),
  };
}

/**
 * Adapts a P3 `HostReport` (camelCase metrics/checks) to the P1
 * `HostReportInput` (snake_case) consumed by `persistHostReports` /
 * `saveHostSnapshot` / `saveHostCheckResults`.
 */
export function toStorageReport(report: HostReport): HostReportInput {
  return {
    host_name: report.hostName,
    host: report.host,
    success: report.success,
    metrics: report.metrics ? toStorageMetrics(report.metrics) : null,
    errors: report.errors ?? [],
    checks: (report.checks ?? []).map(toStorageCheck),
    users: report.users ?? [],
    stage_timings: report.stageTimings ?? [],
  };
}

function diskMountsByHost(config: AppConfig): Record<string, readonly string[]> {
  const map: Record<string, readonly string[]> = {};
  for (const server of config.servers ?? []) {
    if (Array.isArray(server.disk_mounts) && server.disk_mounts.length > 0) {
      map[server.name] = server.disk_mounts;
    }
  }
  return map;
}

/** Default persistence: history + daily summary, latest snapshot, check snapshot. */
function defaultPersistReports(
  db: SqliteDatabase,
  reports: readonly HostReportInput[],
  options: PersistHostReportsOptions,
): void {
  persistHostReports(db, reports, options);
  try {
    saveHostSnapshots(db, reports);
  } catch {
    // Keep the old best-effort isolation if one report cannot be serialised.
    for (const report of reports) {
      try {
        saveHostSnapshot(db, report);
      } catch {
        // One bad host must not abort the whole persistence pass.
      }
    }
  }
  for (const report of reports) {
    if (report.checks && report.checks.length > 0) {
      try {
        saveHostCheckResults(db, report.host_name, report.checks);
      } catch {
        // Best-effort — ditto.
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Retention config
// ---------------------------------------------------------------------------

function buildRetentionConfig(settings: Settings): RetentionConfig {
  const monitoring = section(settings, 'monitoring');
  return {
    hostMetricsMaxPoints: readNumber(monitoring, 'host_metrics_max_points'),
    diskHealthRetentionDays: readNumber(monitoring, 'disk_health_retention_days'),
    diskHealthMaxBatches: readNumber(monitoring, 'disk_health_max_batches'),
    hostDailySummaryRetentionDays: readNumber(monitoring, 'host_daily_summary_retention_days'),
    alertHistoryRetentionDays: readNumber(monitoring, 'alert_history_retention_days'),
    sshAuditRetentionDays: readNumber(monitoring, 'ssh_audit_retention_days'),
  };
}

// ---------------------------------------------------------------------------
// Task builders
// ---------------------------------------------------------------------------

/**
 * Evaluates the system/availability/offline/stale rules for one collection
 * cycle and feeds the shared engine. This is deliberately best-effort: an
 * alerting failure must never abort collection or persistence.
 */
async function evaluateCollectAlerts(
  db: SqliteDatabase,
  config: AppConfig,
  settings: Settings,
  deps: SchedulerWiringDeps,
  reports: readonly HostReport[],
): Promise<void> {
  const engine =
    deps.alertEngine !== undefined
      ? deps.alertEngine
      : await buildDefaultAlertEngine(db, config, settings);
  if (!engine) {
    return;
  }

  const monitoring = section(settings, 'monitoring');
  const alerts = section(settings, 'alerts');
  const globalThresholds = readGlobalThresholds(alerts);
  const offlineFailures = readNumber(alerts, 'offline_failures') ?? DEFAULT_OFFLINE_FAILURES;
  const notifyRecovery = readBoolean(alerts, 'notify_on_recovery', true);
  const intervalSeconds = readNumber(monitoring, 'poll_interval_seconds') ?? 600;
  const now = deps.now ? deps.now() : new Date();
  const hostByName = new Map((config.servers ?? []).map((host) => [host.name, host]));

  const events: AlertEvent[] = [];
  const activeSystem = new Map<string, string[]>();
  const activeAvailability = new Map<string, string[]>();
  const succeeded = new Set<string>();

  for (const report of reports) {
    const hostName = report.hostName;
    const failed = !report.success;
    const failures = bumpCollectionFailure(db, hostName, failed);
    if (failed) {
      events.push(...evaluateOfflineAlerts(hostName, failures, offlineFailures));
      let lastSuccessAt: string | null = null;
      try {
        lastSuccessAt = getLastSuccessAt(db, hostName);
      } catch {
        lastSuccessAt = null;
      }
      events.push(
        ...evaluateStaleAlerts(hostName, lastSuccessAt, {
          now,
          intervalSeconds,
          multiplier: 2,
        }),
      );
      continue;
    }

    succeeded.add(hostName);
    const host = hostByName.get(hostName);
    const thresholds = effectiveThresholds(globalThresholds, host?.alert_rules ?? null);
    const metrics = report.metrics ?? null;
    const diskMounts = (metrics?.diskUsage ?? [])
      .map((row) => ({ present: true, percent: Number(row.percent), mountpoint: row.mountpoint }))
      .filter((row) => Number.isFinite(row.percent));

    const systemEvents = metrics
      ? evaluateSystemAlerts(hostName, metrics, thresholds, { diskMounts })
      : [];
    const availabilityEvents = evaluateAvailabilityAlerts(hostName, report.checks);
    events.push(...systemEvents, ...availabilityEvents);
    activeSystem.set(hostName, systemEvents.map((event) => event.fingerprint));
    activeAvailability.set(hostName, availabilityEvents.map((event) => event.fingerprint));
  }

  if (events.length > 0) {
    try {
      await engine.process(events);
      for (const event of events) {
        try {
          if (deps.events?.live) captureEvidence(db, deps.events.live, event.host_name, event.fingerprint);
          deps.events?.publish({
            type: 'alert',
            host: event.host_name,
            category: event.category,
            severity: event.severity,
            title: event.title,
            fingerprint: event.fingerprint,
          });
        } catch {
          // Event delivery must never fail alert processing.
        }
      }
    } catch (error) {
      console.error('采集告警处理失败', error);
    }
  }

  for (const hostName of succeeded) {
    try {
      await engine.resolve_missing?.(hostName, activeSystem.get(hostName) ?? [], {
        category: 'system',
        notify: notifyRecovery,
      });
      await engine.resolve_missing?.(hostName, activeAvailability.get(hostName) ?? [], {
        category: 'availability',
        notify: notifyRecovery,
      });
      await engine.resolve?.(hostName, 'offline', { notify: notifyRecovery });
      await engine.resolve?.(hostName, 'stale', { notify: notifyRecovery });
    } catch (error) {
      console.error(`采集告警恢复处理失败 ${hostName}`, error);
    }
  }
}

/** Resolves the concrete servers to collect (all when `names` is null). */
function selectServers(config: AppConfig, names: readonly string[] | null): HostConfig[] {
  if (names === null || names === undefined) {
    return config.servers ?? [];
  }
  const wanted = new Set(names);
  return (config.servers ?? []).filter((host) => wanted.has(host.name));
}

/**
 * Hosts currently being collected. Guards the periodic `collect` task and the
 * on-demand `collectHostsNow` path against overlapping cycles on the same host
 * (which would otherwise clobber each other's {@link CollectionStatusRegistry}
 * progress). Hosts already in flight are skipped rather than queued twice.
 */
const collectingHosts = new Set<string>();

/** Detailed outcome of a collection cycle, used by the manual-collect routes. */
export interface CollectCycleResult {
  summary: string;
  started: string[];
  skipped: string[];
}

/**
 * Runs one collection cycle (optionally restricted to `names`) and records
 * per-host lifecycle state in the shared {@link CollectionStatusRegistry}.
 *
 * This is the shared body of the periodic `collect` task and the on-demand
 * {@link collectHostsNow} helper used by the hosts routes' `collectHosts`.
 */
async function runCollectCycle(
  db: SqliteDatabase,
  config: AppConfig,
  settings: Settings,
  deps: SchedulerWiringDeps,
  names: readonly string[] | null,
): Promise<CollectCycleResult> {
  const monitoring = section(settings, 'monitoring');
  const collectHosts = deps.collectAllHosts ?? defaultCollectAllHosts;
  const persist = deps.persistReports ?? defaultPersistReports;
  const registry = getCollectionStatusRegistry(db);
  const cycleStartedAt = Date.now();

  const requested = selectServers(config, names);
  const servers = requested.filter((host) => !collectingHosts.has(host.name));
  const skipped = requested
    .filter((host) => collectingHosts.has(host.name))
    .map((host) => host.name);
  const serverNames = servers.map((host) => host.name);
  if (servers.length === 0) {
    return {
      summary: skipped.length > 0
        ? `skipped ${skipped.length} host(s) already collecting`
        : 'no hosts to collect',
      started: [],
      skipped,
    };
  }
  for (const name of serverNames) collectingHosts.add(name);
  registry.markRunning(serverNames);

  try {
    const collectorConfig: CollectorConfig = {
      ...buildCollectorConfig(config, settings),
      servers,
    };
    const options: CollectAllOptions = {
      runHostChecks: deps.runHostChecks ?? collectorRunHostChecks,
      pool: getCollectorPool(db),
    };
    const reports = await collectHosts(collectorConfig, options);
    const storageReports = reports.map(toStorageReport);
    const tz = readString(monitoring, 'timezone', 'UTC');
    persist(db, storageReports, { diskMounts: diskMountsByHost(config), tz });
    collectionCommitted(db);

    const reportDurations = new Map<string, number>();
    for (const report of reports) {
      const durationMs = report.stageTimings?.reduce(
        (total, timing) => total + (Number.isFinite(timing.ms) ? timing.ms : 0),
        0,
      );
      if (durationMs !== undefined) {
        reportDurations.set(report.hostName, durationMs);
        registry.markDuration(report.hostName, durationMs);
        try {
          deps.events?.publish({
            type: 'collection',
            host: report.hostName,
            ok: report.success,
            duration_ms: Math.round(durationMs),
            error: report.success ? null : report.errors[0]?.message ?? 'collection failed',
          });
        } catch {
          // Event delivery must never fail a collection cycle.
        }
      }
    }

    const failedReports = reports.filter((report) => !report.success);
    const failedNames = new Set(failedReports.map((report) => report.hostName));
    registry.markDone(serverNames.filter((name) => !failedNames.has(name)));
    for (const name of serverNames.filter((n) => failedNames.has(n))) {
      registry.markError([name], 'collection failed');
    }
    try {
      deps.events?.publish({
        type: 'collection',
        scope: 'cycle',
        ok: failedReports.length === 0,
        duration_ms: Math.max(0, Date.now() - cycleStartedAt),
        hosts: reports.length,
        failed: failedReports.length,
      });
    } catch {
      // Event delivery must never fail a collection cycle.
    }

    await evaluateCollectAlerts(db, config, settings, deps, reports);
    return {
      summary: `collected ${reports.length} host(s), ${failedReports.length} failed`,
      started: serverNames,
      skipped,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    registry.markError(serverNames, message);
    throw error;
  } finally {
    for (const name of serverNames) collectingHosts.delete(name);
  }
}

/**
 * On-demand collection used by the hosts routes' `collectHosts` provider.
 *
 * Resolves the current settings, runs a collection cycle for `names` (all
 * servers when `null`), and returns the summary string.
 */
export async function collectHostsNow(
  db: SqliteDatabase,
  config: AppConfig,
  names: readonly string[] | null = null,
  deps: SchedulerWiringDeps = {},
): Promise<string> {
  const settings = loadEffectiveSettings(db);
  const result = await runCollectCycle(db, config, settings, deps, names);
  return result.summary;
}

/**
 * On-demand collection that also reports which hosts were skipped because a
 * cycle was already collecting them. Used by the manual-collect routes so the
 * UI can explain that a request merged into an in-flight run.
 */
export async function collectHostsDetailed(
  db: SqliteDatabase,
  config: AppConfig,
  names: readonly string[] | null = null,
  deps: SchedulerWiringDeps = {},
): Promise<CollectCycleResult> {
  const settings = loadEffectiveSettings(db);
  return runCollectCycle(db, config, settings, deps, names);
}

function buildCollectTask(
  db: SqliteDatabase,
  config: AppConfig,
  settings: Settings,
  deps: SchedulerWiringDeps,
): ScheduledTask {
  // Resolve the interval dynamically so a settings change (poll interval) takes
  // effect on the next tick without a restart. The `settings` argument is only
  // the initial snapshot; the live value is read from the DB each time.
  const currentIntervalSeconds = (): number => {
    const monitoring = section(loadEffectiveSettings(db), 'monitoring');
    return readNumber(monitoring, 'poll_interval_seconds') ?? 600;
  };
  void settings;

  return {
    name: 'collect',
    get intervalSeconds() {
      return currentIntervalSeconds();
    },
    run: async () => (await runCollectCycle(db, config, loadEffectiveSettings(db), deps, null)).summary,
  };
}

/** Builds the SSH-backed disk-health runner for one host. */
function createDefaultDiskRunner(host: HostConfig, settings: Settings): DiskHealthRunner {
  const ssh = section(settings, 'ssh');
  const connectTimeoutSec = readNumber(ssh, 'connect_timeout') ?? 10;
  const hostKeyPolicy = readString(ssh, 'host_key_policy', '') || undefined;
  const client = new SshClient(hostToSshConnectConfig(host, connectTimeoutSec, hostKeyPolicy));
  const sudo = host.sudo_password;
  return {
    run: (command, timeoutMs) => client.run(command, timeoutMs),
    runSudo: (command, timeoutMs) =>
      client.runSudo(command, typeof sudo === 'string' ? sudo : '', timeoutMs),
    close: () => client.close(),
  };
}

/** Builds the disk collector config from the `disk_health` settings section. */
function buildDiskCollectConfig(diskHealth: Record<string, unknown>): DiskHealthCollectConfig {
  const storcli = readStringArray(diskHealth, 'storcli_candidates');
  const rules = asSection(diskHealth['rules']);
  return {
    use_sudo: readBoolean(diskHealth, 'use_sudo', true),
    storcli_candidates: storcli.length > 0 ? storcli : null,
    rules:
      Object.keys(rules).length > 0
        ? (rules as unknown as DiskHealthCollectConfig['rules'])
        : null,
  };
}

/**
 * Builds the production alert engine from the `alerts` settings section.
 * Silences, host groups and per-host rules are injected so a configured
 * maintenance window or threshold override actually takes effect. The heavy
 * `alerts/engine.ts` module (mailer/notify dependencies) is imported lazily so
 * wiring stays cheap when no task ever runs. Returns `null` if construction
 * fails, in which case events are still evaluated but not dispatched.
 */
export async function buildDefaultAlertEngine(
  db: SqliteDatabase,
  config: AppConfig,
  settings: Settings,
): Promise<DiskPollAlertEngine | null> {
  try {
    const { AlertEngine, createNotifierFromTask5 } = await import('../alerts/engine');
    const notifier = createNotifierFromTask5({ smtp: resolveSmtpConfig(db, settings) });
    const alertsConfig = resolveAlertConfig(db, settings);
    const hostGroups: Record<string, string> = {};
    for (const host of config.servers ?? []) {
      hostGroups[host.name] = host.group && host.group.trim() !== '' ? host.group : '未分组';
    }
    return new AlertEngine({
      db,
      config: alertsConfig,
      notifier,
      silences: new SilenceRegistry(db),
      hostGroups,
      perHostRules: config.servers ?? [],
      recordSilenced: true,
    });
  } catch (error) {
    console.error('初始化告警引擎失败', error);
    return null;
  }
}

/**
 * Lazily-built shared engine. Construction is deferred to the first cycle so
 * `buildScheduledTasks` stays synchronous; all tasks receive the same wrapper
 * and therefore the same engine instance (shared streaks/cooldown).
 */
function createLazyAlertEngine(
  db: SqliteDatabase,
  config: AppConfig,
  settings: Settings,
): DiskPollAlertEngine {
  let enginePromise: Promise<DiskPollAlertEngine | null> | null = null;
  const getEngine = (): Promise<DiskPollAlertEngine | null> => {
    if (enginePromise === null) {
      enginePromise = buildDefaultAlertEngine(db, config, settings);
    }
    return enginePromise;
  };
  return {
    async process(events) {
      const engine = await getEngine();
      return engine ? engine.process(events) : [];
    },
    async resolve_missing(hostName, fingerprints, options) {
      const engine = await getEngine();
      return engine?.resolve_missing?.(hostName, fingerprints, options);
    },
    async resolve(hostName, category, options) {
      const engine = await getEngine();
      return engine?.resolve?.(hostName, category, options);
    },
  };
}

/**
 * Builds the `disk-poll` task (P5 Task 11b): for every enabled host it
 * collects disk health, stores it, evaluates disk alerts, feeds them to the
 * alert engine, and prunes old snapshots — mirroring `run_disk_once` in
 * `servermanage/app.py`. A single host failure is isolated and never aborts the
 * remaining hosts.
 */
export function buildDiskPollTask(
  db: SqliteDatabase,
  config: AppConfig,
  settings: Settings,
  deps: SchedulerWiringDeps,
): ScheduledTask {
  const monitoring = section(settings, 'monitoring');
  const diskHealth = section(settings, 'disk_health');
  const intervalSeconds = readNumber(monitoring, 'disk_poll_interval_seconds') ?? 86_400;

  return {
    name: 'disk-poll',
    intervalSeconds,
    run: async () => {
      if (!readBoolean(diskHealth, 'enabled', true)) {
        return 'disk poll skipped (disk_health.enabled=false)';
      }
      const collectDisk = deps.collectDisk ?? defaultCollectDiskHealth;
      const saveDisk = deps.saveDisk ?? defaultSaveDiskHealth;
      const evaluateDisk = deps.evaluateDisk ?? defaultEvaluateDiskAlerts;
      const pruneDisk = deps.pruneDisk ?? defaultPruneDiskHealth;
      const ssh = section(settings, 'ssh');
      const commandTimeoutSec = readNumber(ssh, 'command_timeout') ?? 20;
      const alerts = section(settings, 'alerts');
      const thresholds = asSection(alerts['thresholds']);
      const temperatureThresholdC = readNumber(thresholds, 'disk_temperature_c') ?? 55;
      const collectConfig = buildDiskCollectConfig(diskHealth);
      const retentionDays = readNumber(monitoring, 'disk_health_retention_days') ?? 7;
      const maxBatches = readNumber(monitoring, 'disk_health_max_batches') ?? 100;
      const buildRunner =
        deps.createDiskRunner ?? ((host: HostConfig) => createDefaultDiskRunner(host, settings));
      const engine =
        deps.alertEngine !== undefined
          ? deps.alertEngine
          : deps.diskAlertEngine !== undefined
            ? deps.diskAlertEngine
            : await buildDefaultAlertEngine(db, config, settings);

      const events: AlertEvent[] = [];
      const active = new Map<string, string[]>();
      let reports = 0;
      let failed = 0;

      for (const host of config.servers ?? []) {
        if (host.disk_health?.enabled === false) {
          continue;
        }
        let runner: DiskHealthRunner | null = null;
        try {
          const snapshot = getDiskHealth(db, host.name);
          const previous = snapshot ? diskReportFromSnapshot(snapshot) : null;
          runner = await buildRunner(host);
          const options: CollectDiskHealthOptions = {
            config: collectConfig,
            previous,
            override: host.disk_health ?? null,
            temperatureThresholdC,
            timeoutMs: commandTimeoutSec * 1000,
          };
          const report = await collectDisk(host, runner, options);
          saveDisk(db, report);
          const hostEvents = evaluateDisk(report);
          for (const event of hostEvents) {
            events.push(event);
          }
          active.set(host.name, hostEvents.map((event) => event.fingerprint));
          reports += 1;
        } catch (error) {
          failed += 1;
          const message = error instanceof Error ? error.message : String(error);
          console.error(`磁盘采集失败 ${host.name}: ${message}`);
        } finally {
          if (runner && typeof runner.close === 'function') {
            try {
              await runner.close();
            } catch {
              /* best-effort close */
            }
          }
        }
      }

      if (reports > 0) {
        try {
          pruneDisk(db, retentionDays, maxBatches);
        } catch (error) {
          console.error('磁盘数据清理失败', error);
        }
      }

      let notified = 0;
      if (engine && events.length > 0) {
        try {
          const result = await engine.process(events);
          notified = result.length;
        } catch (error) {
          console.error('磁盘告警处理失败', error);
        }
      }
      if (engine && typeof engine.resolve_missing === 'function') {
        const notifyRecovery = readBoolean(alerts, 'notify_on_recovery', true);
        for (const [hostName, fingerprints] of active) {
          try {
            await engine.resolve_missing(hostName, fingerprints, {
              category: 'disk',
              notify: notifyRecovery,
            });
          } catch (error) {
            console.error(`磁盘告警恢复处理失败 ${hostName}`, error);
          }
        }
      }

      return `disk poll: ${reports} host(s), ${failed} failed, ${notified} alert(s)`;
    },
  };
}

/**
 * Builds the `user-scan` task (P5 Task 11b): runs the P5 `runUserScan` cycle
 * over every user-monitoring-enabled host. Only registered when at least one
 * host opts into user monitoring (mirrors `_build_tasks`).
 */
export function buildUserScanTask(
  db: SqliteDatabase,
  config: AppConfig,
  settings: Settings,
  deps: SchedulerWiringDeps,
): ScheduledTask {
  const userMonitoring = asSection(settings['user_monitoring']);
  const intervalSeconds = readNumber(userMonitoring, 'scan_interval_seconds') ?? 3600;
  const runScan = deps.runUserScan ?? defaultRunUserScan;

  return {
    name: 'user-scan',
    intervalSeconds,
    background: true,
    run: async () => {
      const summary = await runScan({ db, config, alertEngine: deps.alertEngine ?? null });
      return `user scan: ${summary.hosts_done}/${summary.hosts_total} host(s), ${summary.accounts} account(s), ${summary.hosts_failed} failed`;
    },
  };
}

/**
 * Builds the SMTP client config from the `smtp` settings section, or `null`
 * when no host is configured (the oracle's `config.smtp is None` branch). The
 * password is read from the encrypted secret store, matching `secrets.py`.
 */
function resolveSmtpConfig(db: SqliteDatabase, settings: Settings): SmtpConfig | null {
  const smtp = section(settings, 'smtp');
  const host = readString(smtp, 'host', '').trim();
  if (host === '') {
    return null;
  }
  return {
    host,
    port: readNumber(smtp, 'port') ?? 587,
    username: readString(smtp, 'username', ''),
    password: readSecretText(db, SECRET_SMTP_PASSWORD) ?? '',
    useSsl: readBoolean(smtp, 'use_ssl', false),
    fromAddr: readString(smtp, 'from_addr', ''),
    toAddrs: readStringArray(smtp, 'to_addrs'),
  };
}

/**
 * `daily-report` task — ports `app.py::run_daily_report`: collect a fresh
 * snapshot, persist it, build the `DailyReport`, email the technical variant,
 * then (when enabled) a second executive variant to its own recipients.
 */
function buildDailyReportTask(
  db: SqliteDatabase,
  config: AppConfig,
  settings: Settings,
  deps: SchedulerWiringDeps,
  calendar: CalendarSpec,
): ScheduledTask {
  const report = section(settings, 'report');
  const monitoring = section(settings, 'monitoring');
  const subjectPrefix = readString(report, 'subject_prefix', '[Server Daily Report]');

  const collectHosts = deps.collectAllHosts ?? defaultCollectAllHosts;
  const persist = deps.persistReports ?? defaultPersistReports;
  const render = deps.renderReport ?? defaultRenderReport;
  const send = deps.sendReport ?? defaultSendReport;
  const clock = deps.now ?? (() => new Date());

  return {
    name: 'daily-report',
    calendar,
    run: async () => {
      const collectorConfig = buildCollectorConfig(config, settings);
      const options: CollectAllOptions = {
        runHostChecks: deps.runHostChecks ?? collectorRunHostChecks,
      };
      const reports = await collectHosts(collectorConfig, options);
      const generatedAt = clock().toISOString();
      const daily = buildDailyReport(reports, { generatedAt, subjectPrefix });

      // Python persists first (`storage.enabled`), then bails out on missing SMTP.
      const tz = readString(monitoring, 'timezone', 'UTC');
      persist(db, reports.map(toStorageReport), { diskMounts: diskMountsByHost(config), tz });

      const smtp = resolveSmtpConfig(db, settings);
      if (!smtp) {
        return 'skipped: smtp not configured';
      }

      const rendered = render(daily, 'technical');
      const dailyRecipients = resolveReportRecipients(db, 'daily', smtp.toAddrs);
      await send(
        smtp,
        buildMessage({
          subject: rendered.subject,
          fromAddr: smtp.fromAddr,
          toAddrs: dailyRecipients,
          textBody: rendered.textBody,
          htmlBody: rendered.htmlBody,
        }),
      );

      const executive = asSection(report['executive']);
      if (readBoolean(executive, 'enabled', false)) {
        const executivePrefix = readString(executive, 'subject_prefix', '[Leader Summary]');
        const executiveReport = buildDailyReport(reports, {
          generatedAt,
          subjectPrefix: executivePrefix,
        });
        const executiveRendered = render(executiveReport, 'executive');
        const executiveTo = readStringArray(executive, 'to_addrs');
        const executiveRecipients = resolveReportRecipients(
          db,
          'executive',
          executiveTo.length > 0 ? executiveTo : smtp.toAddrs,
        );
        await send(
          smtp,
          buildMessage({
            subject: executiveRendered.subject,
            fromAddr: smtp.fromAddr,
            toAddrs: executiveRecipients,
            textBody: executiveRendered.textBody,
            htmlBody: executiveRendered.htmlBody,
          }),
        );
      }

      return `sent daily report: ${rendered.subject}`;
    },
  };
}

/**
 * `weekly-report` task — ports `app.py::run_weekly_report`: generate the weekly
 * aggregate from the DB, render the `weekly` variant, then email it. Note the
 * oracle renders *before* the SMTP-presence check, so we do too.
 */
function buildWeeklyReportTask(
  db: SqliteDatabase,
  settings: Settings,
  deps: SchedulerWiringDeps,
  calendar: CalendarSpec,
): ScheduledTask {
  const report = section(settings, 'report');
  const weeklySettings = asSection(report['weekly']);
  const monitoring = section(settings, 'monitoring');
  const tz = readString(monitoring, 'timezone', 'UTC') || 'UTC';

  const weeklyConfig: WeeklyReportConfigLike = {
    enabled: readBoolean(weeklySettings, 'enabled', true),
    subjectPrefix: readString(weeklySettings, 'subject_prefix', DEFAULT_WEEKLY_SUBJECT_PREFIX),
    busyThreshold: readNumber(weeklySettings, 'busy_threshold') ?? DEFAULT_BUSY_THRESHOLD,
    idleThreshold: readNumber(weeklySettings, 'idle_threshold') ?? DEFAULT_IDLE_THRESHOLD,
    time: readString(weeklySettings, 'time', '16:00'),
    weekday: readNumber(weeklySettings, 'weekday') ?? 4,
  };

  const render = deps.renderReport ?? defaultRenderReport;
  const send = deps.sendReport ?? defaultSendReport;
  const clock = deps.now ?? (() => new Date());

  return {
    name: 'weekly-report',
    calendar,
    run: async () => {
      const weeklyReport = generateWeeklyReport(db, { config: weeklyConfig, tz, now: clock() });
      const rendered = render(weeklyReport, 'weekly');

      const smtp = resolveSmtpConfig(db, settings);
      if (!smtp) {
        return 'skipped: smtp not configured';
      }

      await send(
        smtp,
        buildMessage({
          subject: rendered.subject,
          fromAddr: smtp.fromAddr,
          toAddrs: resolveReportRecipients(db, 'weekly', smtp.toAddrs),
          textBody: rendered.textBody,
          htmlBody: rendered.htmlBody,
        }),
      );

      return `sent weekly report: ${rendered.subject}`;
    },
  };
}

function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/** Resolve protected channel credentials only when building a notifier. */
function resolveAlertConfig(db: SqliteDatabase, settings: Settings): import('../alerts/engine').AlertsConfig {
  const alerts = section(settings, 'alerts') as unknown as import('../alerts/engine').AlertsConfig;
  const url = readSecretText(db, SECRET_WEBHOOK_URL);
  return url ? { ...alerts, webhook: { ...alerts.webhook, url } } : alerts;
}

async function defaultEscalateAlerts(
  db: SqliteDatabase,
  settings: Settings,
  now: Date,
): Promise<number> {
  const { runAlertEscalation } = await import('../alerts/escalation');
  const { createNotifierFromTask5 } = await import('../alerts/engine');
  const alerts = resolveAlertConfig(db, settings);
  const notifier = createNotifierFromTask5({ smtp: resolveSmtpConfig(db, settings) });
  return runAlertEscalation(db, alerts, notifier, { now });
}

async function defaultRunDeliveryRetries(
  db: SqliteDatabase,
  settings: Settings,
  now: Date,
): Promise<import('../alerts/delivery-retry').DeliveryRetryResult> {
  const { runDeliveryRetries } = await import('../alerts/delivery-retry');
  const { createNotifierFromTask5 } = await import('../alerts/engine');
  const alerts = resolveAlertConfig(db, settings);
  const notifier = createNotifierFromTask5({ smtp: resolveSmtpConfig(db, settings) });
  return runDeliveryRetries({ db, config: alerts, notifier, now });
}

async function defaultCapacityForecasts(
  db: SqliteDatabase,
  config: AppConfig,
  settings: Settings,
  now: Date,
): Promise<import('../collect/capacity').HostCapacityForecast[]> {
  const { buildCapacityForecasts } = await import('../collect/capacity');
  const tz = readString(section(settings, 'monitoring'), 'timezone', 'UTC') || 'UTC';
  return buildCapacityForecasts(db, config.servers ?? [], { tz, now, days: 30 });
}

function readTaskSchedule(db: SqliteDatabase, taskName: string): Record<string, unknown> {
  const all = asSection(loadAppSettings(db)['task_schedules']);
  return asSection(all[taskName]);
}

function readTaskInterval(db: SqliteDatabase, taskName: string, fallback: number): number {
  const value = readNumber(readTaskSchedule(db, taskName), 'interval_seconds');
  return value !== undefined && value >= 60 ? Math.round(value) : fallback;
}

function readTaskHhmm(db: SqliteDatabase, taskName: string, fallback: string): string {
  const value = readString(readTaskSchedule(db, taskName), 'hhmm', '').trim();
  return value !== '' ? value : fallback;
}

function readTaskWeekday(db: SqliteDatabase, taskName: string, fallback: number): number {
  const value = readNumber(readTaskSchedule(db, taskName), 'weekday');
  return value !== undefined && Number.isInteger(value) && value >= 0 && value <= 6 ? value : fallback;
}

/** `capacity-alert` — warn before disks/memory fill up (default every six hours). */
function buildCapacityAlertTask(
  db: SqliteDatabase,
  config: AppConfig,
  settings: Settings,
  deps: SchedulerWiringDeps,
): ScheduledTask {
  const alerts = section(settings, 'alerts');
  const days = readNumber(alerts, 'capacity_alert_days') ?? 7;
  const clock = deps.now ?? (() => new Date());
  const engine = deps.alertEngine;
  return {
    name: 'capacity-alert',
    intervalSeconds: readTaskInterval(db, 'capacity-alert', 21_600),
    run: async () => {
      if (engine === undefined || engine === null) {
        return 'skipped: no alert engine';
      }
      const forecasts = deps.capacityForecasts
        ? await deps.capacityForecasts(db, config, settings, clock())
        : await defaultCapacityForecasts(db, config, settings, clock());
      let count = 0;
      for (const host of forecasts) {
        const events = evaluateCapacityAlerts(host.host_name, host.metrics, { days });
        count += events.length;
        if (events.length > 0) {
          await engine.process(events);
        }
        if (engine.resolve_missing) {
          await engine.resolve_missing(
            host.host_name,
            events.map((event) => event.fingerprint),
            { category: 'capacity', notify: true },
          );
        }
      }
      return count > 0 ? `capacity alerts: ${count}` : 'no capacity alerts';
    },
  };
}

/** `alert-escalate` — notify alerts that missed their SLA (default every minute). */
function buildAlertEscalateTask(
  db: SqliteDatabase,
  settings: Settings,
  deps: SchedulerWiringDeps,
): ScheduledTask {
  const alerts = section(settings, 'alerts');
  const enabled = readBoolean(alerts, 'escalation_enabled', true);
  const clock = deps.now ?? (() => new Date());
  const escalate = deps.escalateAlerts ?? defaultEscalateAlerts;
  return {
    name: 'alert-escalate',
    intervalSeconds: readTaskInterval(db, 'alert-escalate', 60),
    run: async () => {
      if (!enabled) {
        return 'skipped: escalation disabled';
      }
      const count = await escalate(db, settings, clock());
      return count > 0 ? `escalated ${count} alert(s)` : 'no due escalations';
    },
  };
}

function buildAlertDeliveryRetryTask(
  db: SqliteDatabase,
  settings: Settings,
  deps: SchedulerWiringDeps,
): ScheduledTask {
  const clock = deps.now ?? (() => new Date());
  const retry = deps.runDeliveryRetries ?? defaultRunDeliveryRetries;
  return {
    name: 'alert-delivery-retry',
    intervalSeconds: readTaskInterval(db, 'alert-delivery-retry', 60),
    background: true,
    run: async () => {
      const result = await retry(db, settings, clock());
      if (result.due === 0) {
        return 'no due deliveries';
      }
      return `retried ${result.retried}/${result.due}: ${result.succeeded} ok, ${result.failed} failed, ${result.dead} dead`;
    },
  };
}

function buildStorageSampleTask(
  db: SqliteDatabase,
  config: AppConfig,
  settings: Settings,
  deps: SchedulerWiringDeps,
): ScheduledTask {
  const monitoring = section(settings, 'monitoring');
  const retentionDays = readNumber(monitoring, 'storage_sample_retention_days') ?? 180;
  return {
    name: 'storage-sample',
    calendar: { kind: 'daily', hhmm: readTaskHhmm(db, 'storage-sample', '00:00') },
    run: () => {
      const now = deps.now ? deps.now() : new Date();
      const size = deps.directorySize ?? defaultDirectorySize;
      const dataDir = config.dataDir ?? '';
      const dataDirBytes = dataDir ? size(dataDir) : 0;
      recordStorageSample(db, { dbBytes: fileSize(config.dbPath ?? db.name), dataDirBytes, now });
      pruneStorageSamples(db, now, retentionDays);
      return `storage sample day=${now.toISOString().slice(0, 10)} db=${fileSize(config.dbPath ?? db.name)} data=${dataDirBytes}`;
    },
  };
}

/** Scheduled database backup (P2-4): writes backups/auto-<date>.db and keeps N copies. */
function buildBackupTask(
  db: SqliteDatabase,
  config: AppConfig,
  deps: SchedulerWiringDeps,
  schedule: 'daily' | 'weekly',
  keep: number,
): ScheduledTask {
  const hhmm = readTaskHhmm(db, 'backup', '02:00');
  const weekday = readTaskWeekday(db, 'backup', 6);
  return {
    name: 'backup',
    calendar: schedule === 'weekly' ? { kind: 'weekly', hhmm, weekday } : { kind: 'daily', hhmm },
    run: async () => {
      const now = deps.now ? deps.now() : new Date();
      const dir = join(config.dataDir ?? '.', 'backups');
      mkdirSync(dir, { recursive: true });
      const target = join(dir, `auto-${now.toISOString().slice(0, 10)}.db`);
      const backup = deps.backupDatabase ?? defaultBackupDatabase;
      await backup(db, target);
      let deleted = 0;
      try {
        const files = readdirSync(dir)
          .filter((name) => /^auto-\d{4}-\d{2}-\d{2}\.db$/.test(name))
          .sort()
          .reverse();
        for (const name of files.slice(Math.max(1, keep))) {
          rmSync(join(dir, name), { force: true });
          deleted += 1;
        }
      } catch {
        /* best-effort cleanup */
      }
      return `backup written ${target} pruned=${deleted}`;
    },
  };
}

function buildPruneTask(
  db: SqliteDatabase,
  config: AppConfig,
  settings: Settings,
  deps: SchedulerWiringDeps,
): ScheduledTask {
  const prune = deps.pruneRetention ?? defaultPruneRetention;
  const cleanup = deps.cleanupLogs ?? defaultCleanupLogs;
  return {
    name: 'prune',
    // Default hourly, matching the oracle `retention_cleanup` cadence (`app.py:1132`).
    intervalSeconds: readTaskInterval(db, 'prune', 3600),
    run: () => {
      const now = deps.now ? deps.now() : new Date();
      const counts = prune(db, buildRetentionConfig(settings), { now });
      const logs = config.logDir
        ? cleanup(config.logDir, 24, now)
        : { deleted: 0, bytes: 0 };
      return `pruned retention=${JSON.stringify(counts)} logs=${JSON.stringify(logs)}`;
    },
  };
}

/**
 * Builds the concrete scheduled tasks for the runtime scheduler.
 *
 * Settings are read once at build time (mirroring the oracle, which resolves
 * its config before constructing tasks); a settings change therefore takes
 * effect on the next restart, exactly like `poll_interval_seconds`.
 */
/**
 * Default inventory collector: one SSH command per host. Failures are counted
 * but never abort the task, so a host without NVIDIA tooling is harmless.
 */
async function defaultInventoryCollect(
  db: SqliteDatabase,
  config: AppConfig,
  settings: Settings,
  now: Date,
): Promise<number> {
  const { collectHostInventory } = await import('../collect/inventory');
  const { saveInventory } = await import('../storage/inventory');
  let saved = 0;
  for (const host of config.servers ?? []) {
    const runner = createDefaultDiskRunner(host, settings);
    try {
      const result = await collectHostInventory(host.name, runner);
      if (result.items.length > 0) {
        saveInventory(db, host.name, result.items, { now });
        saved += 1;
      }
    } catch {
      // Best-effort per host.
    } finally {
      try {
        runner.close?.();
      } catch {
        // Ignore close failures.
      }
    }
  }
  return saved;
}

function buildInventoryTask(
  db: SqliteDatabase,
  config: AppConfig,
  settings: Settings,
  deps: SchedulerWiringDeps,
): ScheduledTask {
  const collect = deps.inventoryCollect ?? defaultInventoryCollect;
  const clock = deps.now ?? (() => new Date());
  return {
    name: 'inventory',
    intervalSeconds: readTaskInterval(db, 'inventory', 21_600),
    run: async () => {
      const now = clock();
      const saved = await collect(db, config, settings, now);
      return `inventory: ${saved} host(s) updated`;
    },
  };
}

/**
 * `monthly-report` — hourly tick that fires once on the configured day/time and
 * only once per calendar month (`report_runs` guard). The digest aggregates
 * `host_daily_summary` for the previous month.
 */
function buildMonthlyReportTask(
  db: SqliteDatabase,
  settings: Settings,
  deps: SchedulerWiringDeps,
): ScheduledTask {
  const report = section(settings, 'report');
  const monthlySettings = asSection(report['monthly']);
  const monitoring = section(settings, 'monitoring');
  const tz = readString(monitoring, 'timezone', 'UTC') || 'UTC';
  const clock = deps.now ?? (() => new Date());
  const send = deps.sendReport ?? defaultSendReport;
  return {
    name: 'monthly-report',
    intervalSeconds: 3_600,
    run: async () => {
      if (!readBoolean(monthlySettings, 'enabled', false)) {
        return 'skipped: monthly report disabled';
      }
      const now = clock();
      const day = readNumber(monthlySettings, 'day_of_month') ?? 1;
      const hhmm = readString(monthlySettings, 'time', '09:00');
      const [hourText, minuteText] = hhmm.split(':');
      const hour = Number(hourText);
      const minute = Number(minuteText);
      if (now.getDate() !== day || now.getHours() !== hour || now.getMinutes() < minute || now.getMinutes() > minute + 9) {
        return 'skipped: not due';
      }
      const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
      if (hasReportRunSince(db, 'monthly', monthStart)) {
        return 'skipped: already sent this month';
      }
      const smtp = resolveSmtpConfig(db, settings);
      if (!smtp) {
        return 'skipped: smtp not configured';
      }
      const { buildMonthlyReport } = await import('../report/monthly');
      const digest = buildMonthlyReport(db, {
        now,
        tz,
        subjectPrefix: readString(monthlySettings, 'subject_prefix', '[Server Monthly Report]'),
      });
      const monthlyRecipients = resolveReportRecipients(db, 'monthly', smtp.toAddrs);
      try {
        await send(
          smtp,
          buildMessage({
            subject: digest.subject,
            fromAddr: smtp.fromAddr,
            toAddrs: monthlyRecipients,
            textBody: digest.textBody,
            htmlBody: digest.htmlBody,
          }),
        );
        recordReportRun(db, { kind: 'monthly', variant: 'monthly', status: 'sent', recipients: monthlyRecipients });
        return `sent monthly report: ${digest.subject}`;
      } catch (error) {
        recordReportRun(db, {
          kind: 'monthly',
          variant: 'monthly',
          status: 'error',
          error: error instanceof Error ? error.message : String(error),
          recipients: monthlyRecipients,
        });
        throw error;
      }
    },
  };
}

function buildAccountLifecycleTask(
  db: SqliteDatabase,
  settings: Settings,
  deps: SchedulerWiringDeps,
): ScheduledTask {
  const send = deps.sendReport ?? defaultSendReport;
  const policy = asSection(asSection(settings['user_monitoring'])['account_policy']);
  const noticeDays = readNumber(policy, 'notice_days') ?? 7;
  return {
    name: 'account-lifecycle',
    intervalSeconds: readTaskInterval(db, 'account-lifecycle', 3_600),
    run: async () => {
      const {
        expirePlatformAccounts,
        expireServerAccounts,
        listDuePlatformAccountIds,
        listDueServerAccountIds,
      } = await import('../storage/lifecycle');
      // Collect the soon-to-expire IDs first: the expiry call only reports a count.
      const platformIds = listDuePlatformAccountIds(db);
      const serverIds = listDueServerAccountIds(db);
      const platform = expirePlatformAccounts(db);
      const accounts = expireServerAccounts(db);
      const base = `ok: platform=${platform} accounts=${accounts}`;
      try {
        const { runAccountNotices } = await import('../alerts/account-notices');
        const notices = await runAccountNotices(db, {
          now: deps.now ? deps.now() : new Date(),
          noticeDays,
          resolveSmtp: () => resolveSmtpConfig(db, settings),
          send,
          expiredPlatformIds: platformIds,
          expiredServerIds: serverIds,
        });
        return `${base}; ${notices}`;
      } catch (error) {
        return `${base}; notices failed: ${error instanceof Error ? error.message : String(error)}`;
      }
    },
  };
}

export function buildScheduledTasks(options: BuildScheduledTasksOptions): ScheduledTask[] {
  const { db, config } = options;
  const deps = options.deps ?? {};
  const settings = loadEffectiveSettings(db);
  const sharedDeps: SchedulerWiringDeps =
    deps.alertEngine !== undefined || deps.diskAlertEngine !== undefined
      ? deps
      : { ...deps, alertEngine: createLazyAlertEngine(db, config, settings) };

  const tasks: ScheduledTask[] = [
    buildCollectTask(db, config, settings, sharedDeps),
    buildDiskPollTask(db, config, settings, sharedDeps),
  ];

  const report = section(settings, 'report');
  const weekly = asSection(report['weekly']);
  if (readBoolean(report, 'daily_enabled', true)) {
    tasks.push(
      buildDailyReportTask(db, config, settings, deps, {
        kind: 'daily',
        hhmm: readString(report, 'daily_time', '09:00'),
      }),
    );
  }
  if (readBoolean(weekly, 'enabled', true)) {
    tasks.push(
      buildWeeklyReportTask(db, settings, deps, {
        kind: 'weekly',
        hhmm: readString(weekly, 'time', '16:00'),
        weekday: readNumber(weekly, 'weekday') ?? 4,
      }),
    );
  }
  if (readBoolean(asSection(report['monthly']), 'enabled', false)) {
    tasks.push(buildMonthlyReportTask(db, settings, deps));
  }

  const userMonitoring = asSection(settings['user_monitoring']);
  const userMonitoringEnabled = readBoolean(userMonitoring, 'enabled', true);
  const anyUserHost = (config.servers ?? []).some((host) =>
    isUserMonitoringEnabled(host, { user_monitoring: { enabled: userMonitoringEnabled } }),
  );
  if (anyUserHost) {
    tasks.push(buildUserScanTask(db, config, settings, sharedDeps));
  }
  tasks.push(buildAccountLifecycleTask(db, settings, deps));

  const alertsSection = section(settings, 'alerts');
  if (readBoolean(alertsSection, 'enabled', true)) {
    tasks.push(buildAlertDeliveryRetryTask(db, settings, deps));
  }
  if (readBoolean(alertsSection, 'escalation_enabled', true)) {
    tasks.push(buildAlertEscalateTask(db, settings, deps));
  }
  if (readBoolean(section(settings, 'alerts'), 'capacity_alert_enabled', true)) {
    tasks.push(buildCapacityAlertTask(db, config, settings, sharedDeps));
  }
  if ((config.servers ?? []).length > 0) {
    tasks.push(buildInventoryTask(db, config, settings, deps));
  }
  tasks.push(buildPruneTask(db, config, settings, deps));
  tasks.push(buildStorageSampleTask(db, config, settings, deps));

  const backupSchedule = readString(settings['monitoring'] as Settings[string], 'backup_schedule', 'off');
  if (backupSchedule === 'daily' || backupSchedule === 'weekly') {
    const keep = readNumber(settings['monitoring'] as Settings[string], 'backup_keep') ?? 7;
    tasks.push(buildBackupTask(db, config, deps, backupSchedule, Math.max(1, Math.min(60, keep))));
  }
  return tasks;
}

/**
 * Starts the runtime scheduler when both a database and a config are present.
 *
 * Returns `null` when either is missing (health-only boot). The returned
 * `stop()` is idempotent and safe to call from a server `close()` handler.
 */
export function startSchedulerIfConfigured(
  options: StartSchedulerOptions,
): SchedulerHandle | null {
  const { db, config } = options;
  if (!db || !config) {
    return null;
  }
  const settings = loadEffectiveSettings(db);
  const tz = readString(section(settings, 'monitoring'), 'timezone', 'UTC') || 'UTC';
  const tasks = buildScheduledTasks({ db, config, deps: options.deps });
  closeInterruptedRuns(db);
  const scheduler = new Scheduler(tasks, {
    db,
    tz,
    now: options.deps?.now,
    events: options.deps?.events,
  });
  scheduler.start();

  let stopped = false;
  return {
    scheduler,
    stop: () => {
      if (stopped) {
        return;
      }
      stopped = true;
      scheduler.stop();
    },
  };
}
