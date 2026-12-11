/**
 * P2-1: small, generic pool for SSH collection runners.
 *
 * The collector used to build and tear down one SSH client per host on every
 * cycle. That re-authenticates every host every poll interval. This pool keeps
 * healthy runners alive between cycles, evicts closed connections and bounds
 * idle time so a host that disappears cannot pin a socket forever.
 *
 * The pool is deliberately not a general-purpose connection pool: callers
 * lease one runner per host, release it immediately after the collection, and
 * pass `healthy=false` when the SSH layer failed so the connection is dropped.
 */

import { createHash } from 'node:crypto';

import type { HostConfig } from '../config/config';
import type { CollectorRunner } from './collectors';

export interface RunnerPoolOptions<T> {
  factory: (host: T, connectTimeout: number) => Promise<CollectorRunner> | CollectorRunner;
  key: (host: T) => string;
  /** Close runners that have been idle for longer than this. Default 5 min. */
  maxIdleMs?: number;
  /** Optional hard cap on cached runners. Evicts the oldest idle entry. */
  maxEntries?: number;
  now?: () => number;
}

export interface PooledRunner {
  runner: CollectorRunner;
  key: string;
}

interface PoolEntry {
  runner: CollectorRunner;
  lastUsed: number;
  active: number;
}

function runnerIsOpen(runner: CollectorRunner): boolean {
  const candidate = runner as CollectorRunner & { isOpen?: () => boolean };
  return typeof candidate.isOpen !== 'function' || candidate.isOpen();
}

/**
 * Stable cache key for a host's SSH identity. Credentials are hashed so pool
 * keys never retain plaintext passwords/private keys; changing any connection
 * input naturally misses the old entry.
 */
export function hostConnectionKey(host: HostConfig): string {
  const auth = host.auth;
  const material = JSON.stringify({
    name: host.name,
    host: host.host,
    port: host.port,
    username: host.username,
    type: auth.type,
    password: auth.password ?? null,
    keyPath: auth.key_path ?? null,
    keyData: auth.key_data ?? null,
    passphrase: auth.passphrase ?? null,
  });
  const digest = createHash('sha256').update(material).digest('hex').slice(0, 24);
  return `${host.name}\u0000${host.host}:${host.port}\u0000${digest}`;
}

export class RunnerPool<T> {
  private readonly entries = new Map<string, PoolEntry>();
  private readonly pending = new Map<string, Promise<PoolEntry>>();
  private readonly factory: RunnerPoolOptions<T>['factory'];
  private readonly keyOf: RunnerPoolOptions<T>['key'];
  private readonly maxIdleMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: RunnerPoolOptions<T>) {
    this.factory = options.factory;
    this.keyOf = options.key;
    this.maxIdleMs = Math.max(1, options.maxIdleMs ?? 5 * 60_000);
    this.maxEntries = Math.max(1, options.maxEntries ?? 512);
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.entries.size;
  }

  async acquire(host: T, connectTimeout: number): Promise<PooledRunner> {
    const key = this.keyOf(host);
    this.sweep();

    const existing = this.entries.get(key);
    if (existing && runnerIsOpen(existing.runner)) {
      existing.lastUsed = this.now();
      existing.active += 1;
      return { runner: existing.runner, key };
    }
    if (existing) {
      this.drop(key);
    }

    let pending = this.pending.get(key);
    if (!pending) {
      pending = this.createEntry(host, connectTimeout);
      this.pending.set(key, pending);
      void pending.then(
        () => this.pending.delete(key),
        () => this.pending.delete(key),
      );
    }
    const entry = await pending;
    entry.lastUsed = this.now();
    entry.active += 1;
    return { runner: entry.runner, key };
  }

  /**
   * Release a lease. `healthy=false` drops the connection immediately; a
   * healthy runner stays cached for the next cycle.
   */
  release(key: string, healthy = true): void {
    const entry = this.entries.get(key);
    if (!entry) {
      return;
    }
    entry.active = Math.max(0, entry.active - 1);
    entry.lastUsed = this.now();
    if (!healthy) {
      this.drop(key);
    }
  }

  /** Drop one runner, e.g. after the SSH layer reported a failure. */
  discard(key: string): void {
    this.drop(key);
  }

  /** Close runners idle longer than `maxIdleMs`. */
  sweep(): void {
    const cutoff = this.now() - this.maxIdleMs;
    for (const [key, entry] of this.entries) {
      if (entry.active === 0 && entry.lastUsed <= cutoff) {
        this.drop(key);
      }
    }
  }

  /** Best-effort close of every cached connection (tests/shutdown). */
  closeAll(): void {
    for (const key of [...this.entries.keys()]) {
      this.drop(key);
    }
  }

  private async createEntry(host: T, connectTimeout: number): Promise<PoolEntry> {
    // Keep the cache bounded even while requests are in flight.
    if (this.entries.size >= this.maxEntries) {
      this.evictOldestIdle();
    }
    const runner = await this.factory(host, connectTimeout);
    const entry: PoolEntry = { runner, lastUsed: this.now(), active: 0 };
    this.entries.set(this.keyOf(host), entry);
    return entry;
  }

  private evictOldestIdle(): void {
    let oldestKey: string | null = null;
    let oldest = Number.POSITIVE_INFINITY;
    for (const [key, entry] of this.entries) {
      if (entry.active === 0 && entry.lastUsed < oldest) {
        oldest = entry.lastUsed;
        oldestKey = key;
      }
    }
    if (oldestKey !== null) {
      this.drop(oldestKey);
    }
  }

  private drop(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) {
      return;
    }
    this.entries.delete(key);
    try {
      entry.runner.close?.();
    } catch {
      // Teardown is best-effort.
    }
  }
}
