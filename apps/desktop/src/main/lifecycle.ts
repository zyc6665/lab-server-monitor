/**
 * Pure lifecycle helpers for the Electron remote client.
 *
 * The desktop app is a thin client for a central ServerMonitor instance: it
 * never spawns a local backend. Everything here is deliberately free of
 * Electron/`node:fs` side effects so it can be unit tested in plain Node:
 *
 * - CLI/environment server-URL resolution.
 * - Login-item argument assembly and migration decisions.
 * - Window visibility and the single-tray guard.
 */

/** Flag that keeps the app resident in the tray without showing the window. */
export const START_HIDDEN_FLAG = '--start-hidden';
/** Flag that points the desktop client at a central server. */
export const SERVER_URL_FLAG = '--server-url';

function parseFlagValue(argv: readonly string[], flag: string): string | null {
  const prefix = `${flag}=`;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (typeof token !== 'string') {
      continue;
    }
    if (token === flag) {
      const next = argv[i + 1];
      if (typeof next === 'string' && next !== '' && !next.startsWith('--')) {
        return next;
      }
      continue;
    }
    if (token.startsWith(prefix)) {
      const value = token.slice(prefix.length);
      if (value !== '') {
        return value;
      }
    }
  }
  return null;
}

/** True when `flag` appears, even with a missing or empty value. */
function hasFlag(argv: readonly string[], flag: string): boolean {
  const prefix = `${flag}=`;
  return argv.some(
    (token) => typeof token === 'string' && (token === flag || token.startsWith(prefix)),
  );
}

/** Return the raw value of `--server-url` (not yet validated). */
export function parseServerUrlArg(argv: readonly string[]): string | null {
  return parseFlagValue(argv, SERVER_URL_FLAG);
}

/**
 * Validate and normalise a central-server URL.
 *
 * Only absolute `http(s)` origins are accepted. Credentials, query strings,
 * fragments and sub-paths are rejected because the server's API and assets are
 * rooted at `/`; silently dropping a path would point the client at the wrong
 * place.
 */
export function normalizeServerUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return null;
  }
  // Validate the raw spelling before `new URL` normalises it: a missing `//`
  // (`https:example.test`) and dot-segment paths (`https://host/team/..`) both
  // collapse to an origin that would pass a parsed-only check.
  if (!/^https?:\/\/[^/?#]+(?:\/)?$/i.test(trimmed)) {
    return null;
  }
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return null;
    }
    if (url.username !== '' || url.password !== '') {
      return null;
    }
    if (url.pathname !== '/' || url.search !== '' || url.hash !== '') {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

export interface RemoteServerResolution {
  /** Normalised origin, or null when no remote server was configured. */
  url: string | null;
  /** Present when a value was supplied but rejected. */
  error?: string;
}

/**
 * Resolve the central server from `--server-url` or `SERVERMONITOR_REMOTE_URL`.
 * CLI wins over the environment. An explicitly supplied invalid value produces
 * `error` so the caller can fail loudly instead of quietly starting without a
 * server.
 */
export function resolveRemoteServerUrl(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = {},
): RemoteServerResolution {
  const suppliedOnArgv = hasFlag(argv, SERVER_URL_FLAG);
  const fromArgv = parseServerUrlArg(argv);
  if (suppliedOnArgv && (fromArgv === null || fromArgv.trim() === '')) {
    return { url: null, error: '--server-url 需要一个 http(s) 地址' };
  }
  const raw = fromArgv ?? env['SERVERMONITOR_REMOTE_URL']?.trim() ?? '';
  if (raw === '') {
    return { url: null };
  }
  const url = normalizeServerUrl(raw);
  if (url === null) {
    return { url: null, error: `无效的中心服务端地址：${raw}` };
  }
  return { url };
}

/** True when two absolute URLs share the same origin. */
export function isSameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/** True when `argv` requests a hidden tray-only start (`--start-hidden`). */
export function startHidden(argv: readonly string[]): boolean {
  return argv.includes(START_HIDDEN_FLAG);
}

/** Parsed view of the arguments registered for the OS login item. */
export interface LoginItemArgs {
  /** The arguments to pass to `app.setLoginItemSettings({ args })`. */
  args: string[];
  /** True when those arguments request a hidden start. */
  startHidden: boolean;
}

/** Parse the arguments that belong to the OS login item. */
export function parseLoginItemArgs(argv: readonly string[]): LoginItemArgs {
  const args = argv.filter((token): token is string => typeof token === 'string');
  return { args: args.slice(), startHidden: args.includes(START_HIDDEN_FLAG) };
}

/**
 * The exact arguments to register for the login item (autostart, hidden).
 * The central-server origin must travel with the autostart launch; otherwise
 * the next login starts without a configured server.
 */
export function buildLoginItemArgs(serverUrl?: string | null): string[] {
  const args = [START_HIDDEN_FLAG];
  const normalized = serverUrl ? normalizeServerUrl(serverUrl) : null;
  if (normalized) {
    args.push(SERVER_URL_FLAG, normalized);
  }
  return args;
}

/** Subset of Electron's `LoginItemSettings` used by the migration decision. */
export interface LoginItemState {
  openAtLogin: boolean;
  /**
   * Windows-only: false when the Run entry exists but was disabled in Startup
   * Apps. `openAtLogin` stays true in that state, so rewriting the entry would
   * silently re-enable an opt-out.
   */
  executableWillLaunchAtLogin?: boolean;
  /** Windows-only registry entries, including their per-entry enabled flag. */
  launchItems?: Array<{ args: string[]; enabled: boolean }>;
}

function sameArgs(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function matchingLaunchItem(
  state: LoginItemState,
  args: readonly string[],
): { args: string[]; enabled: boolean } | undefined {
  return state.launchItems?.find(
    (item) => Array.isArray(item.args) && sameArgs(item.args, args),
  );
}

function loginItemActive(state: LoginItemState): boolean {
  return state.openAtLogin && state.executableWillLaunchAtLogin !== false;
}

/**
 * Decide whether a legacy local-backend login item should be rewritten to the
 * current remote origin.
 *
 * - A matching remote item is already correct: do nothing.
 * - A disabled Windows item must stay disabled: do nothing. `launchItems` is
 *   checked per matching args because `executableWillLaunchAtLogin` ignores
 *   args and can be true due to a different enabled Run entry.
 * - Only migrate when the legacy `--start-hidden` item is actually active.
 */
export function shouldMigrateLoginItem(
  remote: LoginItemState,
  legacy: LoginItemState,
  remoteArgs: readonly string[] = [],
  legacyArgs: readonly string[] = [],
): boolean {
  const remoteEntry = matchingLaunchItem(remote, remoteArgs);
  if (remoteEntry) {
    return false;
  }
  const legacyEntry = matchingLaunchItem(legacy, legacyArgs);
  if (legacyEntry && !legacyEntry.enabled) {
    return false;
  }
  if (remote.openAtLogin && remote.executableWillLaunchAtLogin === false) {
    return false;
  }
  return !loginItemActive(remote) && loginItemActive(legacy);
}

// ---------------------------------------------------------------------------
// Window visibility
// ---------------------------------------------------------------------------

/** Whether the ready-to-show handler should actually show the window. */
export function shouldShowWindow(opts: { startHidden: boolean }): boolean {
  return !opts.startHidden;
}

// ---------------------------------------------------------------------------
// Single tray + login item (injectable for unit tests)
// ---------------------------------------------------------------------------

/**
 * Returns an idempotent `ensure()` that constructs the tray at most once.
 * Repeated `window-all-closed` / startup calls reuse the same instance.
 */
export function createTrayGuard<T>(factory: () => T): { ensure: () => T; get: () => T | null } {
  let instance: T | null = null;
  return {
    ensure: () => {
      if (instance === null) {
        instance = factory();
      }
      return instance;
    },
    get: () => instance,
  };
}

/** Minimal slice of Electron `app` used for the login item. */
export interface LoginItemApp {
  setLoginItemSettings(settings: { openAtLogin: boolean; args?: string[] }): void;
}

/** Enable/disable autostart; always registers `--start-hidden` and the server URL. */
export function applyLoginItem(
  app: LoginItemApp,
  openAtLogin: boolean,
  serverUrl?: string | null,
): void {
  app.setLoginItemSettings({ openAtLogin, args: buildLoginItemArgs(serverUrl) });
}

/**
 * Roll of this process when taking the single-instance lock.
 *
 * - `primary`: we own the lock and behave normally.
 * - `secondary`: another live instance owns it — focus it and exit.
 * - `degraded`: the lock could not be taken although no live instance owns it.
 */
export type SingleInstanceRole = 'primary' | 'secondary' | 'degraded';

/**
 * Decide how to run given the outcome of `app.requestSingleInstanceLock()`.
 *
 * Electron backs the lock with a symlink under `userData` on Windows. A
 * restricted token (sandbox, or an account without
 * SeCreateSymbolicLinkPrivilege) cannot create symlinks, so the call returns
 * `false` and Chromium logs "Lock file can not be created: Access is denied"
 * even though this is the only instance — the client would then quit without
 * ever showing a window. When the lock path names no live process we therefore
 * fall back to `degraded` and start anyway.
 */
export function decideSingleInstance(input: {
  lockAcquired: boolean;
  lockPid: number | null;
  selfPid: number;
}): SingleInstanceRole {
  if (input.lockAcquired) {
    return 'primary';
  }
  const pid = input.lockPid;
  if (pid !== null && Number.isInteger(pid) && pid > 0 && pid !== input.selfPid) {
    return 'secondary';
  }
  return 'degraded';
}

/**
 * Extract the pid from Chromium's `<hostname>-<pid>` lock symlink target.
 * Returns `null` for anything unexpected so callers can fall back safely.
 */
export function parseLockTarget(target: string | null | undefined): number | null {
  if (typeof target !== 'string') {
    return null;
  }
  const match = /-(\d+)\s*$/.exec(target);
  if (!match) {
    return null;
  }
  const pid = Number.parseInt(match[1], 10);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}
