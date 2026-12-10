import { describe, it, expect } from 'vitest';
import {
  buildBackendArgs,
  parseDataDirArg,
  parseServerUrlArg,
  normalizeServerUrl,
  resolveRemoteServerUrl,
  isSameOrigin,
  startHidden,
  parseLoginItemArgs,
  buildLoginItemArgs,
  shouldMigrateLoginItem,
  shouldShowWindow,
  legacyDbCandidates,
  detectLegacyImport,
  shutdownPlan,
  DEFAULT_DB_FILE_NAME,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  type ShutdownDeps,
} from '../src/main/lifecycle';

const DATA = 'D:\\ServerMonitorData';
const RUNTIME = 'D:\\ServerMonitorData\\runtime.json';

describe('buildBackendArgs', () => {
  it('builds the canonical argv without --import-legacy', () => {
    expect(buildBackendArgs({ dataDir: DATA, runtimePath: RUNTIME })).toEqual([
      '--data-dir',
      DATA,
      '--port',
      '0',
      '--runtime',
      RUNTIME,
    ]);
  });

  it('appends --import-legacy when requested', () => {
    expect(
      buildBackendArgs({ dataDir: DATA, runtimePath: RUNTIME, importLegacy: true }),
    ).toEqual(['--data-dir', DATA, '--port', '0', '--runtime', RUNTIME, '--import-legacy']);
  });

  it('omits --import-legacy when explicitly false', () => {
    const args = buildBackendArgs({ dataDir: DATA, runtimePath: RUNTIME, importLegacy: false });
    expect(args).not.toContain('--import-legacy');
    expect(args).toHaveLength(6);
  });
});

describe('parseDataDirArg', () => {
  it('parses the separated form --data-dir X', () => {
    expect(parseDataDirArg(['electron', '.', '--data-dir', 'E:\\Custom'])).toBe('E:\\Custom');
  });

  it('parses the inline form --data-dir=X', () => {
    expect(parseDataDirArg(['electron', '.', '--data-dir=E:\\Inline'])).toBe('E:\\Inline');
  });

  it('returns null when the flag is missing', () => {
    expect(parseDataDirArg(['electron', '.', '--port', '0'])).toBeNull();
  });

  it('returns null when the separated form has no value', () => {
    expect(parseDataDirArg(['--data-dir'])).toBeNull();
    expect(parseDataDirArg(['--data-dir', '--start-hidden'])).toBeNull();
  });

  it('does not confuse --data-dir with a longer flag name', () => {
    expect(parseDataDirArg(['--data-directory=E:\\Bogus'])).toBeNull();
  });
});

describe('remote server URL', () => {
  it('parses --server-url in both forms', () => {
    expect(parseServerUrlArg(['--server-url', 'https://mon.example.com'])).toBe(
      'https://mon.example.com',
    );
    expect(parseServerUrlArg(['--server-url=https://mon.example.com'])).toBe(
      'https://mon.example.com',
    );
    expect(parseServerUrlArg(['--start-hidden'])).toBeNull();
  });

  it('accepts only clean http(s) origins', () => {
    expect(normalizeServerUrl('https://mon.example.com/')).toBe('https://mon.example.com');
    expect(normalizeServerUrl('http://192.0.2.10:8080')).toBe('http://192.0.2.10:8080');
    expect(normalizeServerUrl('https://user:secret@mon.example.com')).toBeNull();
    expect(normalizeServerUrl('https://mon.example.com/monitor')).toBeNull();
    expect(normalizeServerUrl('https://mon.example.com/?x=1')).toBeNull();
    expect(normalizeServerUrl('https://mon.example.com/team/..')).toBeNull();
    expect(normalizeServerUrl('https:mon.example.com')).toBeNull();
    expect(normalizeServerUrl('file:///etc/passwd')).toBeNull();
    expect(normalizeServerUrl('mon.example.com')).toBeNull();
  });

  it('prefers --server-url over the environment and reports invalid input', () => {
    expect(
      resolveRemoteServerUrl(['--server-url', 'https://cli.example.com'], {
        SERVERMONITOR_REMOTE_URL: 'https://env.example.com',
      }),
    ).toEqual({ url: 'https://cli.example.com' });
    expect(resolveRemoteServerUrl([], { SERVERMONITOR_REMOTE_URL: 'https://env.example.com' })).toEqual({
      url: 'https://env.example.com',
    });
    expect(resolveRemoteServerUrl([], {})).toEqual({ url: null });
    expect(resolveRemoteServerUrl(['--server-url', 'ftp://bad']).error).toContain('无效');
    expect(resolveRemoteServerUrl(['--server-url']).error).toContain('需要一个');
    expect(resolveRemoteServerUrl(['--server-url=']).error).toContain('需要一个');
  });

  it('compares origins, not full URLs', () => {
    expect(isSameOrigin('https://mon.example.com/login', 'https://mon.example.com/')).toBe(true);
    expect(isSameOrigin('https://evil.example.com/', 'https://mon.example.com/')).toBe(false);
    expect(isSameOrigin('not-a-url', 'https://mon.example.com/')).toBe(false);
  });
});

describe('startHidden / shouldShowWindow', () => {
  it('detects --start-hidden', () => {
    expect(startHidden(['electron', '.', '--start-hidden'])).toBe(true);
    expect(startHidden(['electron', '.'])).toBe(false);
  });

  it('hides the window only when startHidden', () => {
    expect(shouldShowWindow({ startHidden: true })).toBe(false);
    expect(shouldShowWindow({ startHidden: false })).toBe(true);
  });
});

describe('parseLoginItemArgs / buildLoginItemArgs', () => {
  it('registers --start-hidden and the remote origin for autostart', () => {
    expect(buildLoginItemArgs()).toEqual(['--start-hidden']);
    expect(buildLoginItemArgs('https://mon.example.com/')).toEqual([
      '--start-hidden',
      '--server-url',
      'https://mon.example.com',
    ]);
    expect(buildLoginItemArgs('not-a-url')).toEqual(['--start-hidden']);
  });

  it('parses login-item args and detects hidden start', () => {
    const parsed = parseLoginItemArgs(['--start-hidden', '--foo']);
    expect(parsed.startHidden).toBe(true);
    expect(parsed.args).toEqual(['--start-hidden', '--foo']);
  });

  it('reports startHidden=false when the flag is absent', () => {
    expect(parseLoginItemArgs(['--verbose']).startHidden).toBe(false);
  });
});

describe('shouldMigrateLoginItem', () => {
  it('rewrites an active legacy local item to the remote origin', () => {
    expect(
      shouldMigrateLoginItem(
        { openAtLogin: false, executableWillLaunchAtLogin: false },
        { openAtLogin: true, executableWillLaunchAtLogin: true },
      ),
    ).toBe(true);
  });

  it('leaves an already-correct remote item alone', () => {
    expect(
      shouldMigrateLoginItem(
        { openAtLogin: true, executableWillLaunchAtLogin: true },
        { openAtLogin: false, executableWillLaunchAtLogin: false },
      ),
    ).toBe(false);
  });

  it('preserves a Windows Startup Apps opt-out', () => {
    expect(
      shouldMigrateLoginItem(
        { openAtLogin: true, executableWillLaunchAtLogin: false },
        { openAtLogin: true, executableWillLaunchAtLogin: true },
      ),
    ).toBe(false);
  });

  it('treats a platform without executableWillLaunchAtLogin as active', () => {
    expect(
      shouldMigrateLoginItem(
        { openAtLogin: false },
        { openAtLogin: true },
      ),
    ).toBe(true);
  });

  it('does not re-enable a disabled legacy entry when another Run entry is enabled', () => {
    expect(
      shouldMigrateLoginItem(
        { openAtLogin: false, executableWillLaunchAtLogin: false },
        {
          openAtLogin: true,
          executableWillLaunchAtLogin: true,
          launchItems: [
            { args: ['--start-hidden'], enabled: false },
            { args: ['--other'], enabled: true },
          ],
        },
        ['--start-hidden', '--server-url', 'https://mon.example.com'],
        ['--start-hidden'],
      ),
    ).toBe(false);
  });

  it('migrates when the matching legacy entry itself is enabled', () => {
    expect(
      shouldMigrateLoginItem(
        { openAtLogin: false, executableWillLaunchAtLogin: false },
        {
          openAtLogin: true,
          executableWillLaunchAtLogin: true,
          launchItems: [{ args: ['--start-hidden'], enabled: true }],
        },
        ['--start-hidden', '--server-url', 'https://mon.example.com'],
        ['--start-hidden'],
      ),
    ).toBe(true);
  });
});

describe('legacyDbCandidates', () => {
  it('orders explicit env then dataDir/../data then cwd/data', () => {
    const candidates = legacyDbCandidates({
      dataDir: 'D:\\ServerMonitorData',
      env: { SERVERMONITOR_LEGACY_DB: 'X:\\legacy.db' },
      cwd: 'C:\\app',
    });
    expect(candidates[0]).toBe('X:\\legacy.db');
    expect(candidates).toContain('D:\\data\\servermonitor.db');
    expect(candidates).toContain('C:\\app\\data\\servermonitor.db');
  });

  it('deduplicates identical candidates', () => {
    const candidates = legacyDbCandidates({
      dataDir: 'D:\\ServerMonitorData',
      env: {},
      cwd: 'D:\\ServerMonitorData\\..\\data\\..\\..', // resolves to D:\ -> D:\data\servermonitor.db
    });
    expect(new Set(candidates).size).toBe(candidates.length);
  });
});

describe('detectLegacyImport', () => {
  const legacy = ['D:\\data\\servermonitor.db'];

  it('true when first run (no new db) and a legacy candidate exists', () => {
    expect(
      detectLegacyImport({
        dataDir: DATA,
        legacyCandidates: legacy,
        exists: (p) => p === legacy[0],
      }),
    ).toBe(true);
  });

  it('false when the new database already exists', () => {
    expect(
      detectLegacyImport({
        dataDir: DATA,
        legacyCandidates: legacy,
        exists: () => true,
      }),
    ).toBe(false);
  });

  it('false when no legacy candidate exists', () => {
    expect(
      detectLegacyImport({
        dataDir: DATA,
        legacyCandidates: legacy,
        exists: () => false,
      }),
    ).toBe(false);
  });

  it('uses the configured db file name', () => {
    const dbPath = `${DATA}\\custom.db`;
    expect(
      detectLegacyImport({
        dataDir: DATA,
        legacyCandidates: legacy,
        exists: (p) => p === dbPath,
        dbFileName: 'custom.db',
      }),
    ).toBe(false);
  });

  it('exposes the shared default db file name', () => {
    expect(DEFAULT_DB_FILE_NAME).toBe('servermonitor.db');
  });
});

describe('shutdownPlan', () => {
  function recorder(exitAwaited: boolean | Promise<boolean>) {
    const calls: string[] = [];
    const deps: ShutdownDeps = {
      kill: () => calls.push('kill'),
      waitExit: async (timeoutMs: number) => {
        calls.push(`waitExit:${timeoutMs}`);
        return typeof exitAwaited === 'boolean' ? exitAwaited : await exitAwaited;
      },
      forceKill: () => calls.push('forceKill'),
      timeoutMs: 7000,
    };
    return { calls, deps };
  }

  it('runs kill -> waitExit and returns graceful when the process exits in time', async () => {
    const { calls, deps } = recorder(true);
    const plan = shutdownPlan(deps);
    await expect(plan.run()).resolves.toBe('graceful');
    expect(calls).toEqual(['kill', 'waitExit:7000']);
    expect(calls).not.toContain('forceKill');
  });

  it('force-kills after the wait times out', async () => {
    const { calls, deps } = recorder(false);
    const plan = shutdownPlan(deps);
    await expect(plan.run()).resolves.toBe('forced');
    expect(calls).toEqual(['kill', 'waitExit:7000', 'forceKill']);
  });

  it('honours a custom timeout', async () => {
    const { calls, deps } = recorder(true);
    deps.timeoutMs = 1500;
    const plan = shutdownPlan(deps);
    await plan.run();
    expect(calls).toEqual(['kill', 'waitExit:1500']);
  });

  it('declares the ladder order and defaults the timeout to 7000ms', () => {
    const { deps } = recorder(true);
    const plan = shutdownPlan(deps);
    expect(plan.steps).toEqual(['kill', 'waitExit', 'forceKill']);
    expect(plan.timeoutMs).toBe(7000);
    expect(DEFAULT_SHUTDOWN_TIMEOUT_MS).toBe(7000);
  });

  it('still force-kills when waitExit rejects', async () => {
    const calls: string[] = [];
    const plan = shutdownPlan({
      kill: () => calls.push('kill'),
      waitExit: async () => {
        calls.push('waitExit');
        throw new Error('boom');
      },
      forceKill: () => calls.push('forceKill'),
    });
    await expect(plan.run()).resolves.toBe('forced');
    expect(calls).toEqual(['kill', 'waitExit', 'forceKill']);
  });
});
