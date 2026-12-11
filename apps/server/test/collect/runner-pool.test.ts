import { describe, expect, it, vi } from 'vitest';

import type { HostConfig } from '../../src/config/config';
import type { CollectorRunner } from '../../src/collect/collectors';
import { collectAllHosts } from '../../src/collect/collectors';
import type { Stage } from '../../src/collect/commands';
import type { HostMetrics } from '../../src/collect/types';
import { RunnerPool, hostConnectionKey } from '../../src/collect/runner-pool';

function host(overrides: Partial<HostConfig> = {}): HostConfig {
  return {
    name: 'alpha',
    host: '10.0.0.1',
    port: 22,
    username: 'monitor',
    auth: { type: 'password', password: 'secret' },
    tags: [],
    disk_mounts: [],
    group: 'default',
    owner: '',
    location: '',
    notes: '',
    checks: [],
    allow_user_write: false,
    ...overrides,
  } as HostConfig;
}

function fakeRunner(): CollectorRunner & { open: boolean; closes: number } {
  return {
    open: true,
    closes: 0,
    isOpen() {
      return this.open;
    },
    run: () => ({ stdout: '', stderr: '', exitStatus: 0 }),
    close() {
      this.open = false;
      this.closes += 1;
    },
  };
}

describe('RunnerPool', () => {
  it('reuses a healthy runner across leases', async () => {
    const runner = fakeRunner();
    const factory = vi.fn(() => runner);
    const pool = new RunnerPool<HostConfig>({ factory, key: hostConnectionKey });

    const first = await pool.acquire(host(), 10);
    pool.release(first.key);
    const second = await pool.acquire(host(), 10);
    pool.release(second.key);

    expect(second.runner).toBe(runner);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(pool.size).toBe(1);
  });

  it('replaces a runner whose socket has closed', async () => {
    const firstRunner = fakeRunner();
    const secondRunner = fakeRunner();
    const factory = vi.fn().mockReturnValueOnce(firstRunner).mockReturnValueOnce(secondRunner);
    const pool = new RunnerPool<HostConfig>({ factory, key: hostConnectionKey });

    const first = await pool.acquire(host(), 10);
    pool.release(first.key);
    firstRunner.open = false;
    const second = await pool.acquire(host(), 10);

    expect(second.runner).toBe(secondRunner);
    expect(firstRunner.closes).toBe(1);
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it('closes and evicts a runner released as unhealthy', async () => {
    const runner = fakeRunner();
    const pool = new RunnerPool<HostConfig>({ factory: () => runner, key: hostConnectionKey });

    const lease = await pool.acquire(host(), 10);
    pool.release(lease.key, false);

    expect(runner.closes).toBe(1);
    expect(pool.size).toBe(0);
  });

  it('sweeps idle connections but leaves active leases alone', async () => {
    let now = 1_000;
    const idle = fakeRunner();
    const active = fakeRunner();
    const factory = vi.fn()
      .mockReturnValueOnce(idle)
      .mockReturnValueOnce(active);
    const pool = new RunnerPool<HostConfig>({
      factory,
      key: hostConnectionKey,
      maxIdleMs: 100,
      now: () => now,
    });

    const idleLease = await pool.acquire(host(), 10);
    pool.release(idleLease.key);
    const activeLease = await pool.acquire(host({ name: 'beta' }), 10);

    now += 101;
    pool.sweep();

    expect(idle.closes).toBe(1);
    expect(active.closes).toBe(0);
    expect(pool.size).toBe(1);
    pool.release(activeLease.key);
  });

  it('coalesces concurrent acquires for the same host', async () => {
    let resolveFactory: ((runner: CollectorRunner) => void) | null = null;
    const runner = fakeRunner();
    const factory = vi.fn(
      () => new Promise<CollectorRunner>((resolve) => {
        resolveFactory = resolve;
      }),
    );
    const pool = new RunnerPool<HostConfig>({ factory, key: hostConnectionKey });

    const firstPromise = pool.acquire(host(), 10);
    const secondPromise = pool.acquire(host(), 10);
    resolveFactory?.(runner);
    const [first, second] = await Promise.all([firstPromise, secondPromise]);

    expect(first.runner).toBe(runner);
    expect(second.runner).toBe(runner);
    expect(factory).toHaveBeenCalledTimes(1);
    pool.release(first.key);
    pool.release(second.key);
  });

  it('keys credentials by hash and changes with connection inputs', () => {
    const base = hostConnectionKey(host());
    expect(hostConnectionKey(host({ port: 2222 }))).not.toBe(base);
    expect(hostConnectionKey(host({ auth: { type: 'password', password: 'other' } }))).not.toBe(base);
    expect(base).not.toContain('secret');
  });

  it('keeps a healthy collector connection and drops it after an ssh failure', async () => {
    const healthy = fakeRunner();
    const broken = fakeRunner();
    broken.run = () => {
      throw new Error('connection lost');
    };
    const acquire = vi.fn()
      .mockResolvedValueOnce({ runner: healthy, key: 'healthy' })
      .mockResolvedValueOnce({ runner: broken, key: 'broken' });
    const release = vi.fn();
    const pool = { acquire, release };

    const reports = await collectAllHosts(
      { servers: [host({ name: 'alpha' }), host({ name: 'beta' })], app: { concurrency: 1 } } as never,
      {
        pool: pool as never,
        buildCommandMap: () => ({ hostname: 'hostname' }) as unknown as Record<Stage, string>,
        parseResults: () => ({ hostname: 'x' }) as unknown as HostMetrics,
      },
    );

    expect(reports.map((report) => report.success)).toEqual([true, false]);
    expect(release).toHaveBeenNthCalledWith(1, 'healthy', true);
    expect(release).toHaveBeenNthCalledWith(2, 'broken', false);
  });
});
