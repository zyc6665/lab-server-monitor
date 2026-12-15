/**
 * Collection orchestration — 1:1 TypeScript port of `servermanage/collectors.py`.
 *
 * Two entry points:
 * - {@link collectHostReport} drives one host over a single runner: it executes
 *   every stage of the command map in order, records per-stage failures as
 *   `HostCollectionError`s (non-fatal), and returns a fully parsed `HostReport`.
 *   An ssh exception aborts the host; a parser exception is reported as
 *   `stage: 'parse'`.
 * - {@link collectAllHosts} fans out over `config.servers`, honouring
 *   `config.app.concurrency` with a small order-preserving pool and always
 *   closing each runner.
 *
 * Deliberate divergences from the Python oracle (also noted in the task report):
 * - The Python `parse_results(results, host)` receives the raw command results
 *   and applies the `host.name` hostname fallback itself. The ported
 *   `parseHostMetrics(raw)` only receives successful-stage **stdout strings**,
 *   so this layer applies the `host.name` fallback and the `collectedAt` stamp.
 * - `runHostChecks` is an injectable dependency. Availability checks live in a
 *   later migration (P4); when the dependency is not supplied this layer returns
 *   `checks: []` instead of importing `availability`.
 * - Per-stage wall-clock timing (`HostReport.stageTimings`, P1-1) is a Node-only
 *   additive extension: each command stage is timed around
 *   `sshRunner.run`, and a failed stage is retried up to
 *   `monitoring.stage_retries` times (0–3, default 1) while its `ms` accumulates
 *   across attempts. An ssh-layer exception is recorded once as `stage: 'ssh'`
 *   and still aborts the host; parse/checks failures keep their prior behaviour
 *   and carry no timing entry.
 * - Timeout units: the config `ssh.command_timeout` is in seconds (as in the
 *   Python config), while the ported `SshClient.run` takes **milliseconds**, so
 *   {@link collectAllHosts} converts it (`* 1000`) before calling a runner.
 *   `connectTimeout` stays in seconds because it feeds `SshConnectConfig.connectTimeoutSec`.
 */

import type { HostConfig } from '../config/config';
import { nowIsoUtc } from '../storage/time';
import { buildBatchCommand, DOCKER_STAGES, GPU_STAGES, parseBatchOutput } from './batch';
import type { BatchStageTiming } from './batch';
import type { HostCapabilities } from './capabilities';
import { cachedHostCapabilities, rememberHostCapabilities } from './capabilities';
import type { RunnerPool } from './runner-pool';
import type { Stage } from './commands';
import { buildCommandMap as defaultBuildCommandMap } from './commands';
import { parseHostMetrics as defaultParseHostMetrics } from './parsers';
import { SshClient } from './ssh-client';
import type { HostKeyPolicy, SshConnectConfig } from './ssh-client';
import { emptyHostMetrics } from './types';
import type {
  CommandResult,
  GpuSummaryQuality,
  HostCheckResult,
  HostCollectionError,
  HostMetrics,
  HostReport,
  StageTiming,
} from './types';

// ---------------------------------------------------------------------------
// Configuration / dependency-injection surface
// ---------------------------------------------------------------------------

const DEFAULT_CONNECT_TIMEOUT_SEC = 10;
const DEFAULT_COMMAND_TIMEOUT_SEC = 20;

/** `monitoring.stage_retries` default (P1-1) and the clamp enforced on read. */
const DEFAULT_STAGE_RETRIES = 1;
const MAX_STAGE_RETRIES = 3;

/**
 * Structural view of the `ssh` settings section (`config/service.ts`
 * `publicSettings().ssh`). Optional on {@link CollectorConfig} so the existing
 * `AppConfig` (which carries neither `ssh` nor `app`) remains assignable.
 */
export interface CollectorSshConfig {
  connect_timeout: number;
  command_timeout: number;
  host_key_policy?: string;
}

/** Structural view of the `app` runtime section. */
export interface CollectorAppConfig {
  concurrency?: number | null;
}

/**
 * Structural view of the `monitoring` settings section — only the knobs the
 * collector itself honours (P1-1 `stage_retries`).
 */
export interface CollectorMonitoringConfig {
  stage_retries?: number | null;
  /** Merge the stage commands into one SSH exec; defaults to true in production. */
  batch_commands?: boolean | null;
}

/**
 * The subset of the application config `collectAllHosts` needs. Mirrors the
 * Python `AppConfig` fields used by `collect_all_hosts`
 * (`config.servers`, `config.ssh.connect_timeout/command_timeout`,
 * `config.app.concurrency`); `monitoring` is a Node-only additive section.
 */
export interface CollectorConfig {
  servers: HostConfig[];
  ssh?: CollectorSshConfig | null;
  app?: CollectorAppConfig | null;
  monitoring?: CollectorMonitoringConfig | null;
}

/** Minimal runner surface a host is collected through (real or fake). */
export interface CollectorRunner {
  run(command: string, timeoutMs: number): Promise<CommandResult> | CommandResult;
  close?(): void;
  /** Optional health probe used by the connection pool (defaults to open). */
  isOpen?(): boolean;
  /** Optional writable dial timeout (seconds), assigned by `collectHostReport`. */
  connectTimeout?: number;
}

/** Injected availability-check runner (migrated in P4; absent here). */
export type RunHostChecks = (
  host: HostConfig,
  runner: CollectorRunner,
  checks: HostConfig['checks'],
  commandTimeout: number,
) => Promise<HostCheckResult[]> | HostCheckResult[];

/** Options for {@link collectHostReport} (mirrors Python keyword arguments). */
export interface CollectHostOptions {
  connectTimeout: number;
  commandTimeout: number;
  buildCommandMap?: () => Record<Stage, string>;
  parseResults?: (raw: Partial<Record<Stage, string>>) => HostMetrics;
  runHostChecks?: RunHostChecks;
  /** Retries per failed command stage (`monitoring.stage_retries`, clamped 0..3). */
  stageRetries?: number;
  /** Monotonic clock seam for `stageTimings`; defaults to `Date.now`. */
  now?: () => number;
  /** Runs all stages in one SSH exec with markers instead of one channel each. */
  batching?: boolean;
  /** Cached Docker/NVIDIA capabilities; `null`/undefined means probe this run. */
  capabilities?: HostCapabilities | null;
}

/** Builds a runner for one host; receives the config connect timeout (seconds). */
export type RunnerFactory = (
  host: HostConfig,
  connectTimeout: number,
) => Promise<CollectorRunner> | CollectorRunner;

/** Options for {@link collectAllHosts}. */
export interface CollectAllOptions {
  buildRunner?: RunnerFactory;
  buildCommandMap?: () => Record<Stage, string>;
  parseResults?: (raw: Partial<Record<Stage, string>>) => HostMetrics;
  runHostChecks?: RunHostChecks;
  /** Overrides `config.monitoring.stage_retries` when supplied. */
  stageRetries?: number;
  /** Overrides `config.monitoring.batch_commands` when supplied. */
  batching?: boolean;
  /** Monotonic clock seam for `stageTimings`; defaults to `Date.now`. */
  now?: () => number;
  /**
   * Optional cross-cycle SSH connection pool. When supplied, healthy runners
   * are kept open between collection cycles instead of being closed in
   * `finally`.
   */
  pool?: RunnerPool<HostConfig>;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Port of `_result_failed`: `exit_status != 0`; `undefined`/`null` also fail. */
function resultFailed(result: CommandResult | null | undefined): boolean {
  return result == null || result.exitStatus !== 0;
}

/** Port of `str(exc)` for a thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Non-negative elapsed milliseconds between two `now()` samples. */
function elapsedMs(now: () => number, startedAt: number): number {
  return Math.max(0, now() - startedAt);
}

/** Bound for the single batched SSH exec; individual stages are not killed. */
function batchTimeoutMs(commandTimeout: number): number {
  return Math.min(300_000, Math.max(commandTimeout, 20_000) * 6);
}

interface BatchedCollection {
  results: Map<Stage, CommandResult>;
  timings: BatchStageTiming[];
  nvidiaAvailable?: boolean;
}

function gpuSummaryQuality(
  result: CommandResult | undefined,
  rows: HostMetrics['gpuSummary'],
  available?: boolean,
): GpuSummaryQuality {
  if (!result) return available === false ? 'not_installed' : 'execution_failed';
  if (result.exitStatus === 127) return 'not_installed';
  const output = result.stdout.trim();
  if (/^no devices were found\.?$/i.test(output || result.stderr.trim())) return 'no_devices';
  if (resultFailed(result)) return 'execution_failed';
  if (!output) return 'no_devices';
  if (!rows.length) return 'parse_failed';
  if (rows.length !== output.split(/\r?\n/).filter((line) => line.trim()).length ||
      rows.some((row) => row.utilizationPercent === null || row.temperatureC === null ||
        row.memoryUsedMb === null || row.memoryTotalMb === null)) return 'partial';
  return 'ok';
}

/**
 * Runs the command map in one SSH exec, retrying only the stages that failed.
 * A malformed/timed-out batch throws so the caller can fall back to the legacy
 * per-stage path; that keeps a single bad host from losing its whole report.
 */
async function runBatchedStages(
  host: HostConfig,
  sshRunner: CollectorRunner,
  commandMap: Record<Stage, string>,
  opts: CollectHostOptions,
  retries: number,
  timeout: number,
): Promise<BatchedCollection> {
  const cached = opts.capabilities ?? cachedHostCapabilities(host);
  let capabilities: HostCapabilities | null = cached ? { ...cached } : null;
  const pending = new Set<Stage>(Object.keys(commandMap) as Stage[]);
  const results = new Map<Stage, CommandResult>();
  const timingByStage = new Map<Stage, { ms: number; ok: boolean; error?: string }>();

  for (let attempt = 0; pending.size > 0 && attempt <= retries; attempt += 1) {
    const entries = (Object.entries(commandMap) as Array<[Stage, string]>).filter(([stage]) =>
      pending.has(stage),
    );
    const subset = Object.fromEntries(entries) as Record<Stage, string>;
    const { command, token } = buildBatchCommand(subset, {
      capabilities,
      stageTimeoutSeconds: Math.max(1, Math.ceil(opts.commandTimeout / 1000)),
    });

    const result = await sshRunner.run(command, timeout);
    if (result.exitStatus === 124) {
      throw new Error('batched collection timed out');
    }
    const parsed = parseBatchOutput(result.stdout, token);
    if (parsed.results.size === 0 && !entries.every(([stage]) =>
      (DOCKER_STAGES.includes(stage) && parsed.capabilities.docker === false) ||
      (GPU_STAGES.includes(stage) && parsed.capabilities.nvidia === false),
    )) {
      throw new Error('batched collection returned no stage markers');
    }

    if (parsed.capabilities.docker !== undefined || parsed.capabilities.nvidia !== undefined) {
      capabilities = {
        docker: parsed.capabilities.docker ?? capabilities?.docker ?? false,
        nvidia: parsed.capabilities.nvidia ?? capabilities?.nvidia ?? false,
      };
    }

    for (const [stage, stageResult] of parsed.results) {
      results.set(stage, stageResult);
      const timing = timingByStage.get(stage);
      const ms = parsed.timings.find((entry) => entry.stage === stage)?.ms ?? 0;
      if (timing) {
        timing.ms += ms;
        timing.ok = stageResult.exitStatus === 0;
        if (!timing.ok) timing.error = stageResult.stdout.trim() || `command exited ${stageResult.exitStatus}`;
        else delete timing.error;
      } else {
        const ok = stageResult.exitStatus === 0;
        timingByStage.set(stage, {
          ms,
          ok,
          ...(ok ? {} : { error: stageResult.stdout.trim() || `command exited ${stageResult.exitStatus}` }),
        });
      }
      if (stageResult.exitStatus === 0) pending.delete(stage);
    }

    // A tool that is known to be absent produced no stage at all; drop it from
    // the retry set instead of treating it as a failed command.
    for (const stage of [...pending]) {
      if (parsed.results.has(stage)) continue;
      const absentDocker = (DOCKER_STAGES as readonly string[]).includes(stage) && capabilities?.docker === false;
      const absentGpu = (GPU_STAGES as readonly string[]).includes(stage) && capabilities?.nvidia === false;
      if (absentDocker || absentGpu) pending.delete(stage);
    }
  }

  if (capabilities) rememberHostCapabilities(host, capabilities);

  const timings: BatchStageTiming[] = [];
  for (const stage of Object.keys(commandMap) as Stage[]) {
    const timing = timingByStage.get(stage);
    if (!timing) continue;
    timings.push({ stage, ms: timing.ms, ok: timing.ok, ...(timing.error ? { error: timing.error } : {}) });
  }
  return { results, timings, nvidiaAvailable: capabilities?.nvidia };
}

/** A failure `HostReport` that keeps the exact errors accumulated so far. */
function reportWithErrors(
  host: HostConfig,
  errors: HostCollectionError[],
  stageTimings: StageTiming[] = [],
): HostReport {
  return {
    hostName: host.name,
    host: host.host,
    success: false,
    metrics: emptyHostMetrics(),
    errors,
    checks: [],
    users: [],
    stageTimings,
  };
}

/** Convenience wrapper for a single-stage failure report. */
function failureReport(
  host: HostConfig,
  stage: string,
  message: string,
  stageTimings: StageTiming[] = [],
): HostReport {
  return reportWithErrors(host, [{ stage, message }], stageTimings);
}

/** `monitoring.stage_retries` clamped to integers in `[0, 3]` (default 1). */
function clampStageRetries(value: number | null | undefined): number {
  const integer = Math.trunc(value ?? DEFAULT_STAGE_RETRIES);
  if (!Number.isFinite(integer)) {
    return DEFAULT_STAGE_RETRIES;
  }
  return Math.min(MAX_STAGE_RETRIES, Math.max(0, integer));
}

/**
 * Port of the `if getattr(ssh_runner, "connect_timeout", None) is not None: ...
 * except Exception: pass` block: only assign when the attribute already exists
 * and is not `None`, and swallow assignment errors (e.g. readonly property).
 */
function assignConnectTimeout(runner: CollectorRunner, connectTimeout: number): void {
  const target = runner as { connectTimeout?: number | null };
  if (target.connectTimeout === undefined || target.connectTimeout === null) {
    return;
  }
  try {
    target.connectTimeout = connectTimeout;
  } catch {
    // Best-effort, matching Python's `except Exception: pass`.
  }
}

/** Normalise an arbitrary `host_key_policy` string to a valid policy. */
function toHostKeyPolicy(value: string | undefined): HostKeyPolicy {
  return value === 'strict' || value === 'insecure' || value === 'tofu' ? value : 'tofu';
}

/** Port of `SSHClientWrapper._build_connect_kwargs` onto {@link SshConnectConfig}. */
export function hostToSshConnectConfig(
  host: HostConfig,
  connectTimeoutSec: number,
  hostKeyPolicy?: string,
): SshConnectConfig {
  const cfg: SshConnectConfig = {
    host: host.host,
    port: host.port,
    username: host.username,
    connectTimeoutSec,
    hostKeyPolicy: toHostKeyPolicy(hostKeyPolicy),
  };

  const auth = host.auth;
  if (auth.type === 'password') {
    if (auth.password != null) {
      cfg.password = auth.password;
    }
  } else if (auth.type === 'key') {
    if (auth.key_data) {
      cfg.privateKey = auth.key_data;
    } else if (auth.key_path) {
      cfg.privateKeyPath = auth.key_path;
    } else {
      throw new Error('SSH key is not configured');
    }
    if (auth.passphrase) {
      cfg.keyPassphrase = auth.passphrase;
    }
  }
  return cfg;
}

/** `max(1, config.app.concurrency ?? 1)`, tolerant of non-finite input. */
function resolveConcurrency(config: CollectorConfig): number {
  const configured = config.app?.concurrency ?? 1;
  const integer = Math.trunc(configured);
  if (!Number.isFinite(integer)) {
    return 1;
  }
  return Math.max(1, integer);
}

// ---------------------------------------------------------------------------
// Single-host collection
// ---------------------------------------------------------------------------

/**
 * Port of `collect_host_report`. Runs every stage sequentially over
 * `sshRunner`, records per-stage failures, parses the successful stdout, and
 * applies checks when injected.
 *
 * Every command stage is timed (`stageTimings`, P1-1) and a failed stage is
 * retried up to `opts.stageRetries` extra times with the elapsed time of all
 * attempts summed into one entry. An ssh-layer exception aborts the host and is
 * recorded as a single `stage: 'ssh'` timing.
 */
export async function collectHostReport(
  host: HostConfig,
  sshRunner: CollectorRunner,
  opts: CollectHostOptions,
): Promise<HostReport> {
  assignConnectTimeout(sshRunner, opts.connectTimeout);

  const commandMap = (opts.buildCommandMap ?? defaultBuildCommandMap)();
  const parseResults = opts.parseResults ?? defaultParseHostMetrics;
  const retries = clampStageRetries(opts.stageRetries);
  const now = opts.now ?? Date.now;

  const results = new Map<Stage, CommandResult>();
  const errors: HostCollectionError[] = [];
  const stageTimings: StageTiming[] = [];

  let batched: BatchedCollection | null = null;
  if (opts.batching) {
    try {
      batched = await runBatchedStages(
        host,
        sshRunner,
        commandMap,
        opts,
        retries,
        batchTimeoutMs(opts.commandTimeout),
      );
    } catch {
      // A shell syntax issue, missing markers or a batch timeout should not
      // lose the host; fall back to the proven per-stage path.
      batched = null;
    }
  }

  if (batched) {
    for (const timing of batched.timings) {
      if (!timing.ok) {
        errors.push({ stage: timing.stage, message: timing.error ?? 'command failed' });
      }
      stageTimings.push({
        stage: timing.stage,
        ms: timing.ms,
        ok: timing.ok,
        ...(timing.error ? { error: timing.error } : {}),
      });
    }
    for (const [stage, result] of batched.results) {
      results.set(stage, result);
    }
  } else {
    for (const [stage, command] of Object.entries(commandMap) as Array<[Stage, string]>) {
      const startedAt = now();
      let result: CommandResult | undefined;
      let attempts = 0;

      for (;;) {
        try {
          result = await sshRunner.run(command, opts.commandTimeout);
        } catch (error) {
          // An ssh-layer exception aborts the whole host immediately.
          const message = errorMessage(error);
          errors.push({ stage: 'ssh', message });
          stageTimings.push({ stage: 'ssh', ms: elapsedMs(now, startedAt), ok: false, error: message });
          return reportWithErrors(host, errors, stageTimings);
        }

        attempts += 1;
        if (!resultFailed(result) || attempts > retries) {
          break;
        }
      }

      const ms = elapsedMs(now, startedAt);
      if (resultFailed(result)) {
        const message = result?.stderr || `command exited ${result?.exitStatus}`;
        errors.push({ stage, message });
        stageTimings.push({ stage, ms, ok: false, error: message });
      } else {
        stageTimings.push({ stage, ms, ok: true });
      }
      if (result !== undefined) {
        results.set(stage, result);
      }
    }
  }

  // Only successful stages contribute their stdout to the parser.
  const raw: Partial<Record<Stage, string>> = {};
  for (const [stage, result] of results) {
    if (!resultFailed(result)) {
      raw[stage] = result.stdout;
    }
  }

  let metrics: HostMetrics;
  try {
    metrics = parseResults(raw);
  } catch (error) {
    errors.push({ stage: 'parse', message: errorMessage(error) });
    return reportWithErrors(host, errors, stageTimings);
  }

  if (!metrics.hostname) {
    metrics = { ...metrics, hostname: host.name };
  }
  if (!metrics.collectedAt) {
    metrics = { ...metrics, collectedAt: nowIsoUtc() };
  }
  if (commandMap.gpu_summary) {
    const quality = gpuSummaryQuality(results.get('gpu_summary'), metrics.gpuSummary, batched?.nvidiaAvailable);
    metrics = { ...metrics, gpuSummaryQuality: quality };
    if (quality === 'parse_failed') {
      const message = 'nvidia-smi returned no parseable GPU rows';
      errors.push({ stage: 'gpu_summary', message });
      const timing = stageTimings.find((item) => item.stage === 'gpu_summary');
      if (timing) Object.assign(timing, { ok: false, error: message });
    }
  }

  let checks: HostCheckResult[] = [];
  if (opts.runHostChecks) {
    try {
      checks = (await opts.runHostChecks(host, sshRunner, host.checks, opts.commandTimeout)) ?? [];
    } catch (error) {
      // Availability checks are non-fatal: record and continue.
      errors.push({ stage: 'checks', message: errorMessage(error) });
      checks = [];
    }
  }

  return {
    hostName: host.name,
    host: host.host,
    success: !errors.some((error) => error.stage === 'ssh'),
    metrics,
    errors,
    checks,
    users: [],
    stageTimings,
  };
}

// ---------------------------------------------------------------------------
// Multi-host collection
// ---------------------------------------------------------------------------

/**
 * Order-preserving, dependency-free `p-limit` style pool: at most `limit`
 * invocations of `fn` run at once, and results keep the input order.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R> | R,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  if (items.length === 0) {
    return results;
  }

  const effectiveLimit = Math.max(1, Math.min(Math.trunc(limit) || 1, items.length));
  let nextIndex = 0;

  const worker = async (): Promise<void> => {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) {
        return;
      }
      results[index] = await fn(items[index], index);
    }
  };

  await Promise.all(Array.from({ length: effectiveLimit }, () => worker()));
  return results;
}

/**
 * Port of `collect_all_hosts`. Collects every configured server, sequentially
 * when concurrency is 1 or there is a single host, otherwise via
 * {@link mapWithConcurrency}. Each runner is closed in `finally`; a factory or
 * collection exception becomes a per-host `stage: 'ssh'` failure.
 */
export async function collectAllHosts(
  config: CollectorConfig,
  opts: CollectAllOptions = {},
): Promise<HostReport[]> {
  const hosts = config.servers ?? [];
  if (hosts.length === 0) {
    return [];
  }

  const ssh = config.ssh ?? undefined;
  const connectTimeout = ssh?.connect_timeout ?? DEFAULT_CONNECT_TIMEOUT_SEC;
  // Config is seconds; the runner contract (`SshClient.run`) is milliseconds.
  const commandTimeout = (ssh?.command_timeout ?? DEFAULT_COMMAND_TIMEOUT_SEC) * 1000;
  // P1-1: `monitoring.stage_retries`, overridable per call, clamped 0..3.
  const stageRetries = clampStageRetries(
    opts.stageRetries ?? config.monitoring?.stage_retries ?? undefined,
  );
  // Production opts in via buildCollectorConfig; direct/test callers stay on the
  // legacy path unless they explicitly request batching.
  const batching = opts.batching ?? config.monitoring?.batch_commands === true;

  const buildRunner: RunnerFactory =
    opts.buildRunner ??
    ((host, timeoutSec) =>
      new SshClient(hostToSshConnectConfig(host, timeoutSec, ssh?.host_key_policy)));
  const buildCommandMap = opts.buildCommandMap ?? defaultBuildCommandMap;
  const parseResults = opts.parseResults ?? defaultParseHostMetrics;
  const runHostChecks = opts.runHostChecks;
  const now = opts.now ?? Date.now;

  const collectOne = async (host: HostConfig): Promise<HostReport> => {
    let runner: CollectorRunner | undefined;
    let pooledKey: string | null = null;
    let released = false;
    try {
      if (opts.pool) {
        const lease = await opts.pool.acquire(host, connectTimeout);
        runner = lease.runner;
        pooledKey = lease.key;
      } else {
        runner = await buildRunner(host, connectTimeout);
      }
      const report = await collectHostReport(host, runner, {
        connectTimeout,
        commandTimeout,
        buildCommandMap,
        parseResults,
        runHostChecks,
        stageRetries,
        now,
        batching,
        capabilities: cachedHostCapabilities(host),
      });
      if (pooledKey !== null) {
        // A staged command failure keeps the socket; an SSH-layer failure
        // means the connection is no longer trustworthy.
        const sshFailed = report.errors.some((error) => error.stage === 'ssh');
        opts.pool?.release(pooledKey, !sshFailed);
        released = true;
      }
      return report;
    } catch (error) {
      if (pooledKey !== null) {
        opts.pool?.release(pooledKey, false);
        released = true;
      }
      return failureReport(host, 'ssh', errorMessage(error), []);
    } finally {
      if (runner && !opts.pool) {
        try {
          runner.close?.();
        } catch {
          // Mirror Python's best-effort `close()` in the `finally` block.
        }
      } else if (pooledKey !== null && !released) {
        opts.pool?.release(pooledKey, false);
      }
    }
  };

  const concurrency = resolveConcurrency(config);
  if (concurrency === 1 || hosts.length === 1) {
    const reports: HostReport[] = [];
    for (const host of hosts) {
      reports.push(await collectOne(host));
    }
    return reports;
  }

  return mapWithConcurrency(hosts, concurrency, (host) => collectOne(host));
}
