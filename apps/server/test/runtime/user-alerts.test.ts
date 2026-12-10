import { afterEach, describe, expect, it } from 'vitest';

import type { HostConfig } from '../../src/config/config';
import type { HostUserAccount } from '../../src/collect/types';
import type { CollectHostUsersResult, UserScanRunner } from '../../src/users/scan';
import type { HostUserScanner, UserAlertEngine, UserScanRunnerFactory } from '../../src/users/collection';
import { runUserScan } from '../../src/users/collection';
import type { AlertEvent } from '../../src/alerts/rules';
import { saveAppSettings } from '../../src/storage/settings';
import { cleanupStorageTests, freshDb, type TestDb } from '../storage-helpers';

afterEach(cleanupStorageTests);

const NOW = new Date(Date.UTC(2026, 0, 1, 0, 0, 0));

function host(name: string): HostConfig {
  return { name } as unknown as HostConfig;
}

function account(username: string): HostUserAccount {
  return {
    hostName: 'host-a',
    username,
    uid: 1001,
    gid: 1001,
    primaryGroup: 'users',
    gecos: username,
    home: `/home/${username}`,
    shell: '/bin/bash',
    groups: ['users', 'docker'],
    inDocker: true,
    inSudo: false,
    homeExists: true,
    homeOwner: username,
    homeGroup: 'users',
    homeMode: '0700',
    homeSizeBytes: 500,
    dataExists: false,
    dataOwner: null,
    dataGroup: null,
    dataMode: null,
    dataSizeBytes: null,
    dataSupported: false,
    usageReadable: true,
    usageStale: false,
    usageCollectedAt: null,
    collectedAt: null,
    state: 'present',
  } as unknown as HostUserAccount;
}

function result(accounts: HostUserAccount[]): CollectHostUsersResult {
  return { accounts, usageReadable: true, usageRefreshed: false, usageCursor: null };
}

function runners(): UserScanRunnerFactory {
  return () => {
    const runner: UserScanRunner & { close: () => void } = {
      run: async () => ({ stdout: '', stderr: '', exitStatus: 0 }),
      runSudo: async () => ({ stdout: '', stderr: '', exitStatus: 0 }),
      close: () => {},
    };
    return runner;
  };
}

function fakeEngine(): UserAlertEngine & { events: AlertEvent[]; resolved: string[][] } {
  const events: AlertEvent[] = [];
  const resolved: string[][] = [];
  return {
    events,
    resolved,
    process(batch) {
      events.push(...batch);
      return batch;
    },
    resolve_missing(hostName, fingerprints) {
      resolved.push([hostName, ...fingerprints]);
    },
  };
}

async function scan(
  db: TestDb,
  engine: UserAlertEngine,
  scanner: HostUserScanner,
  now = NOW,
): Promise<void> {
  await runUserScan({
    db,
    config: { servers: [host('host-a')] },
    runScan: scanner,
    runnerFactory: runners(),
    now,
    alertEngine: engine,
  });
}

describe('user alerts wiring', () => {
  it('is silent on the first scan and emits user-added on the next one', async () => {
    const { db } = freshDb();
    saveAppSettings(db, 'user_monitoring', { enabled: true });
    const engine = fakeEngine();
    let accounts = [account('alice')];
    await scan(db, engine, () => result(accounts));
    expect(engine.events).toEqual([]);

    accounts = [account('alice'), account('bob')];
    await scan(db, engine, () => result(accounts), new Date(NOW.getTime() + 60_000));
    const added = engine.events.find((event) => event.fingerprint.startsWith('user-added:'));
    expect(added?.fingerprint).toBe('user-added:host-a:bob');
    expect(engine.events.some((event) => event.fingerprint === 'user-added:host-a:alice')).toBe(false);
    // The one-shot announcement is never auto-resolved.
    expect(engine.resolved.flat().some((fp) => fp.startsWith('user-added:'))).toBe(false);
  });

  it('reports a baseline account missing from the snapshot as user-present', async () => {
    const { db } = freshDb();
    saveAppSettings(db, 'user_monitoring', { enabled: true });
    const engine = fakeEngine();
    let accounts = [account('alice'), account('bob')];
    await scan(db, engine, () => result(accounts));
    accounts = [account('alice')];
    await scan(db, engine, () => result(accounts), new Date(NOW.getTime() + 60_000));
    const missing = engine.events.find((event) => event.fingerprint.startsWith('user-present:'));
    expect(missing?.fingerprint).toBe('user-present:host-a:bob');
    expect(missing?.title).toBe('账号缺失');
  });

  it('does nothing when no engine is supplied', async () => {
    const { db } = freshDb();
    saveAppSettings(db, 'user_monitoring', { enabled: true });
    const calls: string[] = [];
    const scanner: HostUserScanner = () => {
      calls.push('scan');
      return result([account('alice')]);
    };
    await runUserScan({
      db,
      config: { servers: [host('host-a')] },
      runScan: scanner,
      runnerFactory: runners(),
      now: NOW,
    });
    expect(calls).toEqual(['scan']);
  });
});
