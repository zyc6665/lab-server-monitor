import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { buildBatchCommand, parseBatchOutput } from '../../src/collect/batch';
import { buildCommandMap, type Stage } from '../../src/collect/commands';
import {
  clearHostCapabilityCache,
  cachedHostCapabilities,
} from '../../src/collect/capabilities';
import { collectHostReport } from '../../src/collect/collectors';
import type { CollectorRunner } from '../../src/collect/collectors';
import { emptyHostMetrics } from '../../src/collect/types';
import type { CommandResult } from '../../src/collect/types';
import type { HostConfig } from '../../src/config/config';

afterEach(() => clearHostCapabilityCache());

function makeHost(overrides: Partial<HostConfig> = {}): HostConfig {
  return {
    name: 'web-1',
    host: '10.0.0.1',
    port: 22,
    username: 'ops',
    auth: { type: 'password', password: 'secret' },
    tags: [],
    disk_mounts: ['/'],
    group: 'g',
    owner: 'o',
    location: 'l',
    notes: '',
    checks: [],
    allow_user_write: false,
    ...overrides,
  };
}

function tokenOf(command: string): string {
  const match = /__([a-f0-9]+)_CAP_%s/.exec(command);
  if (!match) throw new Error('command has no marker token');
  return match[1];
}

function batchReply(
  command: string,
  stages: Record<string, { stdout?: string; exitStatus?: number }>,
  caps: { docker?: boolean; nvidia?: boolean } = {},
): CommandResult {
  const token = tokenOf(command);
  const lines: string[] = [];
  if (caps.docker !== undefined) lines.push(`__${token}_CAP_docker ${caps.docker ? 1 : 0}`);
  if (caps.nvidia !== undefined) lines.push(`__${token}_CAP_nvidia ${caps.nvidia ? 1 : 0}`);
  let ns = 1_000_000;
  for (const [stage, value] of Object.entries(stages)) {
    lines.push(`__${token}_B_${stage} ${ns}`);
    if (value.stdout) lines.push(value.stdout);
    ns += 2_000_000;
    lines.push(`__${token}_E_${stage} ${value.exitStatus ?? 0} ${ns}`);
  }
  return { stdout: lines.join('\n'), stderr: '', exitStatus: 0 };
}

describe('batched collection command', () => {
  it('rechecks nvidia-smi in the same batch even with a negative cache entry', () => {
    const { command } = buildBatchCommand(
      {
        hostname: 'hostname',
        docker_containers: 'docker ps',
        gpu_summary: 'nvidia-smi',
      } as Record<Stage, string>,
      { capabilities: { docker: false, nvidia: false }, token: 'abc123' },
    );
    expect(command).not.toContain('docker_containers');
    expect(command).toContain('__sm_cap nvidia-smi nvidia');
    expect(command).toContain('__sm_run gpu_summary');
    expect(command).toContain('__sm_cap docker docker');
  });

  it('parses per-stage output, timings and capabilities', () => {
    const output = [
      '__tok_CAP_docker 1',
      '__tok_CAP_nvidia 0',
      '__tok_B_hostname 1000000',
      'web-1',
      '__tok_E_hostname 0 3000000',
      '__tok_B_uptime 4000000',
      'bad output',
      '__tok_E_uptime 2 7000000',
    ].join('\n');
    const parsed = parseBatchOutput(output, 'tok');
    expect(parsed.results.get('hostname')?.stdout).toBe('web-1');
    expect(parsed.results.get('uptime')?.exitStatus).toBe(2);
    expect(parsed.timings.find((entry) => entry.stage === 'hostname')?.ms).toBe(2);
    expect(parsed.timings.find((entry) => entry.stage === 'uptime')).toMatchObject({
      ok: false,
      error: 'bad output',
    });
    expect(parsed.capabilities).toEqual({ docker: true, nvidia: false });
  });

  it('collects all stages in one SSH call and caches absent tools', async () => {
    const host = makeHost();
    const calls: string[] = [];
    const runner: CollectorRunner = {
      run(command) {
        calls.push(command);
        return batchReply(
          command,
          { hostname: { stdout: 'web-1' } },
          { docker: false, nvidia: false },
        );
      },
    };
    const commands = {
      hostname: 'hostname',
      docker_containers: 'docker ps',
      gpu_summary: 'nvidia-smi',
    } as Record<Stage, string>;

    const report = await collectHostReport(host, runner, {
      connectTimeout: 5,
      commandTimeout: 20_000,
      batching: true,
      buildCommandMap: () => commands,
      parseResults: (raw) => ({ ...emptyHostMetrics(), hostname: raw.hostname }),
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('__sm_run hostname');
    expect(report.errors).toEqual([]);
    expect(cachedHostCapabilities(host)).toEqual({ docker: false, nvidia: false });

    await collectHostReport(host, runner, {
      connectTimeout: 5,
      commandTimeout: 20_000,
      batching: true,
      buildCommandMap: () => commands,
      parseResults: (raw) => ({ ...emptyHostMetrics(), hostname: raw.hostname }),
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]).not.toContain('__sm_run docker_containers');
    expect(calls[1]).toContain('__sm_run gpu_summary');
    expect(report.metrics.gpuSummaryQuality).toBe('not_installed');
  });

  it.skipIf(spawnSync('sh', ['-c', 'exit 0']).status !== 0)(
    'runs the generated shell for three dual-card rounds, an outage and immediate recovery',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'gpu-probe-'));
      const host = makeHost();
      const { gpu_summary, gpu_processes } = buildCommandMap();
      let installed = true;
      let calls = 0;
      const runner: CollectorRunner = {
        run(command) {
          calls += 1;
          const path = installed ? 'PATH="$PWD:$PATH"' : 'PATH=/nonexistent';
          const stdout = execFileSync('sh', ['-c', `${path}\n${command}`], { cwd: dir, encoding: 'utf8' });
          return { stdout, stderr: '', exitStatus: 0 };
        },
      };
      try {
        writeFileSync(join(dir, 'nvidia-smi'), [
          '#!/bin/sh',
          'case "$1" in',
          '  --query-gpu=*) echo "0, NVIDIA A100, 0, 31, 0, 81920, GPU-A"; echo "1, NVIDIA A100, 97, 64, 70000, 81920, GPU-B" ;;',
          '  --query-compute-apps=*) echo "GPU-B, 123, 70000, training" ;;',
          'esac',
        ].join('\n'), { mode: 0o755 });
        for (const available of [true, true, true, false, true]) {
          installed = available;
          const report = await collectHostReport(host, runner, {
            connectTimeout: 5, commandTimeout: 5000, batching: true, stageRetries: 0,
            buildCommandMap: () => ({ gpu_summary, gpu_processes }) as Record<Stage, string>,
          });
          expect(cachedHostCapabilities(host)?.nvidia).toBe(available);
          expect(report.metrics.gpuSummary).toHaveLength(available ? 2 : 0);
          expect(report.metrics.gpuSummaryQuality).toBe(available ? 'ok' : 'not_installed');
          if (available) expect(report.metrics.gpuProcesses[0]).toMatchObject({ index: 1, pid: 123 });
          expect(report.errors).toEqual([]);
        }
        expect(calls).toBe(5);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 30_000,
  );

  it('retries only failed stages inside the batch', async () => {
    const host = makeHost({ name: 'retry-host' });
    const calls: string[] = [];
    let attempt = 0;
    const runner: CollectorRunner = {
      run(command) {
        calls.push(command);
        attempt += 1;
        if (attempt === 1) {
          return batchReply(command, {
            hostname: { stdout: 'retry-host' },
            uptime: { stdout: 'transient', exitStatus: 1 },
          });
        }
        return batchReply(command, { uptime: { stdout: 'up 2 days' } });
      },
    };

    const report = await collectHostReport(host, runner, {
      connectTimeout: 5,
      commandTimeout: 20_000,
      batching: true,
      stageRetries: 1,
      buildCommandMap: () =>
        ({ hostname: 'hostname', uptime: 'uptime' }) as Record<Stage, string>,
      parseResults: (raw) => ({ ...emptyHostMetrics(), hostname: raw.hostname }),
    });

    expect(calls).toHaveLength(2);
    expect(calls[1]).not.toContain('__sm_run hostname');
    expect(calls[1]).toContain('__sm_run uptime');
    expect(report.errors).toEqual([]);
    expect(report.stageTimings.find((entry) => entry.stage === 'uptime')?.ok).toBe(true);
  });
});

describe('batched collection fallback', () => {
  it('falls back to the per-stage path when the marker output is unusable', async () => {
    const host = makeHost({ name: 'fallback-host' });
    const calls: string[] = [];
    const runner: CollectorRunner = {
      run(command) {
        calls.push(command);
        if (command.includes('__sm_run')) {
          return { stdout: 'not a batch', stderr: '', exitStatus: 0 };
        }
        return {
          stdout: command === 'hostname' ? 'fallback-host' : 'up 1 day',
          stderr: '',
          exitStatus: 0,
        };
      },
    };

    const report = await collectHostReport(host, runner, {
      connectTimeout: 5,
      commandTimeout: 20_000,
      batching: true,
      buildCommandMap: () =>
        ({ hostname: 'hostname', uptime: 'uptime' }) as Record<Stage, string>,
      parseResults: (raw) => ({ ...emptyHostMetrics(), hostname: raw.hostname }),
    });

    expect(calls).toHaveLength(3);
    expect(report.metrics.hostname).toBe('fallback-host');
    expect(report.errors).toEqual([]);
  });
});
