/**
 * One-SSH-command collection for the 21 monitoring stages.
 *
 * The original collector opens one SSH channel per stage. That is simple but
 * pays connection/channel overhead 21 times per host. This module wraps the
 * same frozen command strings in a single POSIX shell script with unique
 * markers, so the collector can run all stages in one `exec` while preserving
 * per-stage output, exit status and wall-clock timing.
 *
 * The command templates themselves stay unchanged; only the wrapper is new.
 * Absent Docker/NVIDIA tooling is reported as a capability and those stages are
 * omitted on later cycles by the capability cache.
 */
import { randomBytes } from 'node:crypto';

import type { HostCapabilities } from './capabilities';
import type { Stage } from './commands';
import type { CommandResult } from './types';

export interface BatchBuildOptions {
  /**
   * Cached capabilities. `null` means unknown: the script checks the tools and
   * reports what it found; `false` for a tool omits its stages entirely.
   */
  capabilities?: HostCapabilities | null;
  /** Explicit marker token (tests); defaults to a random per-run token. */
  token?: string;
  /** Per-stage `timeout(1)` limit in seconds; 0 disables it. */
  stageTimeoutSeconds?: number;
}

export interface BatchStageTiming {
  stage: Stage;
  ms: number;
  ok: boolean;
  error?: string;
}

export interface ParsedBatch {
  results: Map<Stage, CommandResult>;
  timings: BatchStageTiming[];
  capabilities: Partial<HostCapabilities>;
}

export const DOCKER_STAGES: readonly Stage[] = [
  'docker_containers',
  'docker_status',
  'pid_container_map',
];
export const GPU_STAGES: readonly Stage[] = ['gpu_summary', 'gpu_processes'];

/** POSIX single-quote escaping (safe for arbitrary shell command bodies). */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function isDockerStage(stage: Stage): boolean {
  return DOCKER_STAGES.includes(stage);
}

function isGpuStage(stage: Stage): boolean {
  return GPU_STAGES.includes(stage);
}

/**
 * Builds the single shell command. Stage order is the command map order, so
 * parsers see the same sequence as the legacy path.
 */
export function buildBatchCommand(
  commands: Record<Stage, string>,
  options: BatchBuildOptions = {},
): { command: string; token: string } {
  const token = options.token ?? randomBytes(6).toString('hex');
  const caps = options.capabilities ?? null;
  const timeoutSec = Math.max(0, Math.trunc(options.stageTimeoutSeconds ?? 0));
  const lines: string[] = [
    'set +e',
    'export LC_ALL=C',
    `__sm_now() { date +%s%N 2>/dev/null || printf '0'; }`,
    `__sm_cap() {`,
    `  if command -v "$1" >/dev/null 2>&1; then __sm_v=1; else __sm_v=0; fi`,
    `  printf '\\n__${token}_CAP_%s %s\\n' "$2" "$__sm_v"`,
    `}`,
    `__sm_run() {`,
    `  __sm_stage="$1"`,
    `  __sm_cmd="$2"`,
    `  printf '\\n__${token}_B_%s %s\\n' "$__sm_stage" "$(__sm_now)"`,
    `  if [ "\${3:-0}" -gt 0 ] && command -v timeout >/dev/null 2>&1; then`,
    `    __sm_out=$(timeout -k 2 "$3" sh -c "$__sm_cmd" 2>&1)`,
    `  else`,
    `    __sm_out=$(sh -c "$__sm_cmd" 2>&1)`,
    `  fi`,
    `  __sm_rc=$?`,
    `  printf '%s' "$__sm_out"`,
    `  printf '\\n__${token}_E_%s %s %s\\n' "$__sm_stage" "$__sm_rc" "$(__sm_now)"`,
    `}`,
    '__sm_cap docker docker',
    '__sm_cap nvidia nvidia',
  ];

  for (const [stage, command] of Object.entries(commands) as Array<[Stage, string]>) {
    if (isDockerStage(stage) && caps?.docker === false) continue;
    if (isGpuStage(stage) && caps?.nvidia === false) continue;
    const run = `__sm_run ${stage} ${shellQuote(command)} ${timeoutSec}`;
    if (isDockerStage(stage)) {
      lines.push('if command -v docker >/dev/null 2>&1; then', `  ${run}`, 'fi');
    } else if (isGpuStage(stage)) {
      lines.push('if command -v nvidia-smi >/dev/null 2>&1; then', `  ${run}`, 'fi');
    } else {
      lines.push(run);
    }
  }

  return { command: lines.join('\n'), token };
}

/** Splits batched stdout into per-stage results plus capability observations. */
export function parseBatchOutput(output: string, token: string): ParsedBatch {
  const begin = new RegExp(`^__${token}_B_([a-z_]+) (\\d+)$`);
  const end = new RegExp(`^__${token}_E_([a-z_]+) (\\d+) (\\d+)$`);
  const cap = new RegExp(`^__${token}_CAP_([a-z_]+) ([01])$`);

  const results = new Map<Stage, CommandResult>();
  const timings: BatchStageTiming[] = [];
  const capabilities: Partial<HostCapabilities> = {};

  let currentStage: Stage | null = null;
  let currentStart = 0;
  let buffer: string[] = [];

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine;
    const capMatch = cap.exec(line);
    if (capMatch) {
      if (capMatch[1] === 'docker') capabilities.docker = capMatch[2] === '1';
      if (capMatch[1] === 'nvidia') capabilities.nvidia = capMatch[2] === '1';
      continue;
    }

    const beginMatch = begin.exec(line);
    if (beginMatch) {
      currentStage = beginMatch[1] as Stage;
      currentStart = Number(beginMatch[2]);
      buffer = [];
      continue;
    }

    const endMatch = end.exec(line);
    if (endMatch && currentStage === endMatch[1]) {
      const exitStatus = Number(endMatch[2]);
      const endNs = Number(endMatch[3]);
      const stdout = buffer.join('\n');
      results.set(currentStage, { stdout, stderr: '', exitStatus });
      const ms =
        currentStart > 0 && endNs >= currentStart
          ? Math.max(0, Math.round((endNs - currentStart) / 1_000_000))
          : 0;
      const ok = exitStatus === 0;
      timings.push({
        stage: currentStage,
        ms,
        ok,
        ...(ok ? {} : { error: stdout.trim() || `command exited ${exitStatus}` }),
      });
      currentStage = null;
      buffer = [];
      continue;
    }

    if (currentStage !== null) {
      buffer.push(line);
    }
  }

  return { results, timings, capabilities };
}
