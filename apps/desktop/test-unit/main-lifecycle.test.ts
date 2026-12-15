import { describe, it, expect, vi } from 'vitest';
import {
  parseServerUrlArg,
  normalizeServerUrl,
  resolveRemoteServerUrl,
  isSameOrigin,
  startHidden,
  parseLoginItemArgs,
  buildLoginItemArgs,
  shouldMigrateLoginItem,
  shouldShowWindow,
  createTrayGuard,
  applyLoginItem,
  decideSingleInstance,
  parseLockTarget,
} from '../src/main/lifecycle';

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
    expect(shouldMigrateLoginItem({ openAtLogin: false }, { openAtLogin: true })).toBe(true);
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

describe('createTrayGuard (single tray)', () => {
  it('constructs the tray once across repeated window-all-closed', () => {
    const factory = vi.fn(() => ({ id: 1 }));
    const guard = createTrayGuard(factory);
    expect(guard.get()).toBeNull();
    const first = guard.ensure();
    for (let i = 0; i < 5; i += 1) guard.ensure();
    expect(factory).toHaveBeenCalledTimes(1);
    expect(guard.get()).toBe(first);
  });
});

describe('applyLoginItem', () => {
  it('registers --start-hidden and the server URL when enabling and disabling', () => {
    const app = { setLoginItemSettings: vi.fn() };
    applyLoginItem(app, true, 'https://mon.example.com');
    applyLoginItem(app, false, 'https://mon.example.com');
    expect(app.setLoginItemSettings).toHaveBeenNthCalledWith(1, {
      openAtLogin: true,
      args: ['--start-hidden', '--server-url', 'https://mon.example.com'],
    });
    expect(app.setLoginItemSettings).toHaveBeenNthCalledWith(2, {
      openAtLogin: false,
      args: ['--start-hidden', '--server-url', 'https://mon.example.com'],
    });
  });
});

describe('single-instance lock', () => {
  it('runs normally when the lock is acquired', () => {
    expect(decideSingleInstance({ lockAcquired: true, lockPid: null, selfPid: 10 })).toBe(
      'primary',
    );
  });

  it('yields to another live instance', () => {
    expect(decideSingleInstance({ lockAcquired: false, lockPid: 4242, selfPid: 10 })).toBe(
      'secondary',
    );
  });

  it('yields on a Windows lock refusal even without a symlink pid', () => {
    expect(decideSingleInstance({ platform: 'win32', lockAcquired: false, lockPid: null, selfPid: 10 })).toBe('secondary');
    expect(decideSingleInstance({ platform: 'win32', lockAcquired: true, lockPid: null, selfPid: 10 })).toBe('primary');
  });

  it('falls back to a degraded start when the lock cannot be created', () => {
    // Restricted tokens cannot create Chromium's symlink-backed lock, so no pid
    // is readable even though we are the only instance.
    expect(decideSingleInstance({ lockAcquired: false, lockPid: null, selfPid: 10 })).toBe(
      'degraded',
    );
    expect(decideSingleInstance({ lockAcquired: false, lockPid: 10, selfPid: 10 })).toBe(
      'degraded',
    );
  });

  it('parses the pid out of the lock symlink target', () => {
    expect(parseLockTarget('DESKTOP-ABC-4242')).toBe(4242);
    expect(parseLockTarget('host.example.com-7')).toBe(7);
    expect(parseLockTarget('')).toBeNull();
    expect(parseLockTarget('no-pid')).toBeNull();
    expect(parseLockTarget(null)).toBeNull();
  });
});
