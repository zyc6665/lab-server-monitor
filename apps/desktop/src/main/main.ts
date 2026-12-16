/**
 * Electron main process for the remote-only client.
 *
 * The local shell opens immediately. Server verification is deferred until
 * sign-in (or restoration of a remembered session).
 */
import {
  app,
  BrowserWindow,
  Tray,
  Menu,
  nativeImage,
  shell,
  ipcMain,
  dialog,
  Notification,
  safeStorage,
  session as electronSession,
} from 'electron';
import { release } from 'node:os';
import { memberNotices, type MemberNotice } from '../shared/member-notices';
import { LAB_SERVER, RememberedSession } from './remember-session';
import { mkdirSync, readlinkSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  startHidden,
  shouldShowWindow,
  buildLoginItemArgs,
  shouldMigrateLoginItem,
  createTrayGuard,
  applyLoginItem,
  resolveRemoteServerUrl,
  isSameOrigin,
  decideSingleInstance,
  parseLockTarget,
  type SingleInstanceRole,
} from './lifecycle';
import { readClientConfig, writeClientConfig } from './client-config';
import { showConnectWindow } from './connect-window';
import { createUpdater, type AutoUpdaterLike, type UpdaterControl } from './updater';
import { loadAppIcon } from './icon';
import { latestCrashLog, pruneCrashLogs, writeCrashLog, type CrashEntry } from './crash-log';
import { attachments, isExportKind } from './save-attachment';
import { ServerSession } from './server-session';
import type { EventFeedState, FeedEvent } from './events';
import {
  CookieJar,
  formatFingerprint,
  httpRequest,
  normaliseFingerprint,
  type PeerCertificateInfo,
  type TlsTrust,
} from './api-client';
import {
  fingerprintFromPem,
  forgetCertificate,
  listCertificates,
  loadTrustStore,
  mergeSessionTrust,
  rememberCertificate,
  saveTrustStore,
  trustedFingerprint,
  type TrustedCertificate,
} from './cert-trust';
import type { Identity, LoginResult, TrustedCertificateView } from '../shared/types';

let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let updater: UpdaterControl | null = null;
let connectWin: BrowserWindow | null = null;
let session: ServerSession | null = null;
let eventFeedStop: (() => void) | null = null;
const terminalStops = new Map<string, () => void>();
let eventFeedState: EventFeedState = 'offline';
let quitting = false;
let shuttingDown = false;
let connecting = false;
let currentUrl = '';
let remoteServerUrl: string | null = null;
let userDataDir = '';
let remembered: RememberedSession;
let startupNotice = '';

const START_HIDDEN = startHidden(process.argv);

function initClientDirs(): void {
  try {
    userDataDir = app.getPath('userData');
  } catch {
    userDataDir = '';
  }
  // The logs directory is a convenience: a read-only or restricted profile must
  // not stop the client from starting.
  try {
    mkdirSync(logsDir(), { recursive: true });
  } catch {
    /* logs stay best-effort */
  }
}

function logsDir(): string {
  if (userDataDir) {
    return path.join(userDataDir, 'logs');
  }
  try {
    return app.getPath('logs');
  } catch {
    return path.join(process.cwd(), 'logs');
  }
}

function describeError(error: unknown): { message: string; stack?: string } {
  if (error instanceof Error) {
    return { message: error.message || error.name, stack: error.stack };
  }
  if (error && typeof error === 'object' && 'message' in error) {
    const message = String((error as { message: unknown }).message);
    const stack = (error as { stack?: unknown }).stack;
    return { message, stack: typeof stack === 'string' ? stack : undefined };
  }
  return { message: String(error) };
}

/**
 * Persist a crash entry and prune old logs. Never throws — we may already be
 * unwinding from a fatal error, and the app must keep running / quitting
 * cleanly even when the disk is full or the logs directory is unwritable.
 */
function recordCrash(entry: Omit<CrashEntry, 'at'>): void {
  const dir = logsDir();
  let written: string | null = null;
  try {
    written = writeCrashLog(dir, { ...entry, at: new Date() });
  } catch {
    written = null;
  }
  try {
    pruneCrashLogs(dir, 20);
  } catch {
    /* pruning is best-effort */
  }
  if (written) {
    // eslint-disable-next-line no-console
    console.error(`[crash] ${entry.kind}: ${entry.message}（日志：${written}）`);
  } else {
    // eslint-disable-next-line no-console
    console.error(`[crash] ${entry.kind}: ${entry.message}（无法写入崩溃日志：${dir}）`);
  }
}

/** Register process-level crash handlers as early as possible. */
function installCrashHandlers(): void {
  process.on('uncaughtException', (error) => {
    const { message, stack } = describeError(error);
    recordCrash({ kind: 'uncaughtException', message, stack });
  });
  process.on('unhandledRejection', (reason) => {
    const { message, stack } = describeError(reason);
    recordCrash({ kind: 'unhandledRejection', message, stack });
  });
}

function showWindow(): void {
  if (connectWin && !connectWin.isDestroyed()) {
    connectWin.show();
    connectWin.focus();
    return;
  }
  if (!win) {
    return;
  }
  if (win.isMinimized()) {
    win.restore();
  }
  win.show();
  win.focus();
}

function createWindow(): BrowserWindow {
  const w = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 900,
    minHeight: 640,
    title: 'LiaoLab 服务器系统',
    ...(process.platform === 'win32' && Number(release().split('.')[2]) >= 22621
      ? { backgroundMaterial: 'mica' as const, backgroundColor: '#00000000' }
      : { backgroundColor: '#edf4ff' }),
    show: false,
    // The local renderer provides the draggable title bar
    // with working window controls, so the OS frame must be off — otherwise the
    // user sees two stacked title bars and an extra default menu.
    frame: false,
    autoHideMenuBar: true,
    icon: loadAppIcon() ?? undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  w.once('ready-to-show', () => {
    if (shouldShowWindow({ startHidden: START_HIDDEN })) {
      w.show();
    }
  });
  w.on('close', (e) => {
    if (quitting) {
      return;
    }
    e.preventDefault();
    w.hide();
  });
  wireNavigation(w);
  return w;
}

type SenderEvent = {
  senderFrame?: { url?: string } | null;
  sender?: { getURL?: () => string };
};

/** Absolute file URL of the bundled renderer shell. */
function rendererUrl(): string {
  return pathToFileURL(path.join(__dirname, 'renderer', 'index.html')).href;
}

/** True when the sender is the local renderer page (query/hash ignored). */
function isRendererUrl(url: string): boolean {
  if (url === '') {
    return false;
  }
  const base = url.split('#')[0].split('?')[0];
  return base === rendererUrl();
}

function senderUrl(event: SenderEvent): string {
  return event.senderFrame?.url ?? event.sender?.getURL?.() ?? '';
}

/** The local renderer may use the session API; server pages may not. */
function isRendererSender(event: SenderEvent): boolean {
  return isRendererUrl(senderUrl(event));
}

/** Only the loaded app pages may use the preload bridge. */
function isTrustedSender(event: SenderEvent): boolean {
  const candidate = senderUrl(event);
  if (candidate === '') {
    return false;
  }
  if (isRendererUrl(candidate)) {
    return true;
  }
  return currentUrl !== '' && isSameOrigin(candidate, currentUrl);
}

function wireNavigation(w: BrowserWindow): void {
  w.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });
  const guardNavigation = (event: { preventDefault(): void }, url: string): void => {
    if (isRendererUrl(url) || currentUrl === '' || isSameOrigin(url, currentUrl)) {
      return;
    }
    event.preventDefault();
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
  };
  // `will-redirect` is a separate event: an HTTP 3xx from a compromised or
  // misconfigured server would otherwise replace the trusted page while the
  // preload bridge stays attached.
  w.webContents.on('will-navigate', guardNavigation);
  w.webContents.on('will-redirect', guardNavigation);
}

const trayGuard = createTrayGuard(() => buildTray());

function createTray(): void {
  tray = trayGuard.ensure();
}

function migrateLoginItem(serverUrl: string): void {
  const remoteArgs = buildLoginItemArgs(serverUrl);
  const legacyArgs = buildLoginItemArgs();
  const remoteItem = app.getLoginItemSettings({ args: remoteArgs });
  const legacyItem = app.getLoginItemSettings({ args: legacyArgs });
  if (shouldMigrateLoginItem(remoteItem, legacyItem, remoteArgs, legacyArgs)) {
    applyLoginItem(app, true, serverUrl);
  }
}

function buildTray(): Tray {
  const appIcon = loadAppIcon();
  const tray = new Tray(appIcon ?? nativeImage.createEmpty());
  const menu = Menu.buildFromTemplate([
    { label: '显示主窗口', click: () => showWindow() },
    {
      label: '切换中心服务器…',
      click: () => {
        void switchServer();
      },
    },
    {
      label: '打开日志目录',
      click: () => {
        const dir = logsDir();
        try {
          mkdirSync(dir, { recursive: true });
        } catch {
          /* shell.openPath reports the failure to the user below */
        }
        void shell.openPath(dir);
      },
    },
    {
      label: '打开最近崩溃日志',
      click: () => {
        const dir = logsDir();
        try {
          mkdirSync(dir, { recursive: true });
        } catch {
          /* fall through: openPath will surface the problem */
        }
        const latest = latestCrashLog(dir);
        if (latest) {
          shell.showItemInFolder(latest);
          return;
        }
        void shell.openPath(dir);
      },
    },
    { type: 'separator' },
    {
      label: '开机自启',
      type: 'checkbox',
      checked: (() => {
        const item = app.getLoginItemSettings({
          args: buildLoginItemArgs(remoteServerUrl),
        });
        // `openAtLogin` stays true when Windows Startup Apps disables the Run
        // entry; `executableWillLaunchAtLogin` reflects the actual state.
        return item.openAtLogin && item.executableWillLaunchAtLogin !== false;
      })(),
      click: (item) => {
        applyLoginItem(app, item.checked, remoteServerUrl);
      },
    },
    { type: 'separator' },
    { label: '退出', click: () => app.quit() },
  ]);
  tray.setToolTip('LiaoLab 服务器系统');
  tray.setContextMenu(menu);
  tray.on('double-click', () => showWindow());
  return tray;
}

function initUpdater(): void {
  if (!app.isPackaged) {
    return;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { autoUpdater } = require('electron-updater') as { autoUpdater: AutoUpdaterLike };
    updater = createUpdater({
      autoUpdater,
      currentVersion: app.getVersion(),
      ipcMain,
      isTrustedSender: (event) => isTrustedSender(event as SenderEvent),
      logDir: logsDir(),
      // Background auto-update is on by default; set SERVERMONITOR_AUTO_UPDATE=0
      // to keep manual check/download only.
      autoUpdate: process.env.SERVERMONITOR_AUTO_UPDATE !== '0',
      log: (message) => {
        // eslint-disable-next-line no-console
        console.log(`[update] ${message}`);
      },
      notify: (event) => {
        // Push every update lifecycle change to the renderer so the settings
        // panel reflects checking/downloading/downloaded/error live instead of
        // only when the user clicks a button.
        broadcast('update:status', event);
        if (event.status === 'error') {
          // eslint-disable-next-line no-console
          console.warn(`[update] error: ${event.error ?? 'unknown'}`);
        } else if (event.status === 'downloaded' && Notification.isSupported()) {
          // Make the background update visible: it installs when the app quits.
          try {
            new Notification({
              title: 'LiaoLab 客户端更新',
              body: `${event.version ? `v${event.version} ` : '新版本'}已下载，退出应用后将自动安装。`,
            }).show();
          } catch {
            /* notifications are advisory */
          }
        }
      },
    });
    setTimeout(() => {
      void updater?.check();
    }, 10000);
    // Periodic re-check so a client left running for days still updates; a
    // failed background download is retried on the next cycle.
    const timer = setInterval(() => {
      void updater?.check();
    }, 6 * 60 * 60 * 1000);
    timer.unref?.();
  } catch (error) {
    // eslint-disable-next-line no-console
    console.warn(`[update] 初始化失败（忽略）：${String(error)}`);
  }
}

/** Wire the custom title bar's window buttons (minimize/maximize/close). */
function registerWindowControls(): void {
  ipcMain.handle('member:notice', (event, kind: unknown) => {
    if (!isTrustedSender(event) || !session || !Notification.isSupported() || win?.isFocused()) return;
    if (typeof kind !== 'string' || !Object.hasOwn(memberNotices,kind)) return;
    new Notification({ title: 'LiaoLab · 我的服务器', body: memberNotices[kind as MemberNotice] }).show();
  });
  ipcMain.handle('window:action', (event, action: unknown) => {
    if (!isTrustedSender(event)) {
      return { ok: false };
    }
    const target = BrowserWindow.fromWebContents(event.sender) ?? win;
    if (!target) {
      return { ok: false };
    }
    switch (action) {
      case 'minimize':
        target.minimize();
        break;
      case 'maximize':
        if (target.isMaximized()) {
          target.unmaximize();
        } else {
          target.maximize();
        }
        break;
      case 'close':
        target.close();
        break;
      default:
        return { ok: false };
    }
    return { ok: true, maximized: target.isMaximized() };
  });
}

/** Loads the bundled React shell instead of the remote server UI. */
async function loadRenderer(): Promise<void> {
  if (!win) {
    return;
  }
  await win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

/** Accepts only same-server absolute API paths; rejects origins and schemes. */
function safeApiPath(value: unknown): string | null {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) {
    return null;
  }
  if (value.includes('\\') || value.includes('\u0000') || value.includes('://')) {
    return null;
  }
  return value;
}

/** Sends one IPC message to every renderer window. */
function broadcast(channel: string, payload: unknown): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed()) continue;
    try {
      window.webContents.send(channel, payload);
    } catch {
      // window closed mid-send
    }
  }
}

/**
 * Desktop notification for an alert event.
 *
 * Only fires while the window is in the background; when the user is looking at
 * the app the alert table updates in place.
 */
function notifyAlertEvent(event: FeedEvent): void {
  if (!Notification.isSupported()) return;
  if (win && !win.isDestroyed() && win.isFocused()) return;
  const title = typeof event.title === 'string' ? event.title : '服务器告警';
  const host = typeof event.host === 'string' ? event.host : '';
  const severity = typeof event.severity === 'string' ? event.severity : '';
  const prefix = severity === 'critical' ? '严重' : severity === 'warning' ? '警告' : '提示';
  new Notification({
    title: `${prefix}${host ? ` · ${host}` : ''}`,
    body: title.slice(0, 200),
  }).show();
}

/** Opens the event stream for the current session, replacing any old one. */
function startEventFeed(): void {
  stopEventFeed();
  if (!session) return;
  eventFeedState = 'connecting';
  broadcast('events:state', { state: eventFeedState });
  try {
    eventFeedStop = session.events({
      onEvent: (event) => {
        broadcast('events:event', event);
        if (event.type === 'alert') notifyAlertEvent(event);
      },
      onState: (state) => {
        eventFeedState = state;
        broadcast('events:state', { state });
      },
    });
  } catch (error) {
    // eslint-disable-next-line no-console
    console.warn(`[events] 无法打开事件流：${String(error)}`);
  }
}

/** Closes the event stream (logout, server switch, quit). */
function stopEventFeed(): void {
  if (eventFeedStop) {
    try {
      eventFeedStop();
    } catch {
      // already closed
    }
    eventFeedStop = null;
  }
  if (eventFeedState !== 'offline') {
    eventFeedState = 'offline';
    broadcast('events:state', { state: eventFeedState });
  }
}

/** End the previous user's streams before installing a fresh connection. */
function closeTerminals(previous: ServerSession): void {
  for (const [id, stop] of terminalStops) {
    stop();
    void previous.terminalClose(id).catch(() => { /* best effort while disconnecting */ });
  }
  terminalStops.clear();
}

/** IPC surface used by the native renderer for auth and data access. */
function registerRendererApi(): void {
  ipcMain.handle('server:info', (event) => {
    if (!isTrustedSender(event)) {
      return { url: '' };
    }
    return {
      url: currentUrl, canRemember: remembered.available(currentUrl),
      resume: !!session?.identityCache || !!session?.loginCookie,
      notice: startupNotice,
    };
  });

  ipcMain.handle('api:download', async (event, kind: unknown) => {
    if (!isRendererSender(event) || !session || !isExportKind(kind)) throw new Error('无法导出');
    const identity = session.identityCache;
    if (!identity || (kind !== 'mine' && identity.role !== 'admin')) throw new Error('无权导出');
    const url = session.serverUrl;
    const spec = attachments[kind];
    const choice = await dialog.showSaveDialog({
      title: spec.title,
      defaultPath: spec.name + '-' + new Date().toISOString().slice(0, 10) + '.' + spec.ext,
      filters: [{ name: spec.title, extensions: [spec.ext] }],
    });
    if (choice.canceled || !choice.filePath) return false;
    if (session.serverUrl !== url || session.identityCache !== identity) throw new Error('登录状态已改变，请重试');
    await session.download(kind, choice.filePath);
    return true;
  });

  ipcMain.handle('auth:identity', async (event): Promise<Identity | null> => {
    if (!isRendererSender(event) || !session) {
      return null;
    }
    const active = session;
    const identity = await active.identity();
    if (active !== session) return null;
    if (identity && eventFeedStop === null) startEventFeed();
    if (!identity) {
      stopEventFeed();
      active.clearCookies();
      remembered.clear();
    }
    return identity;
  });

  ipcMain.handle('server:probe', async (event) => {
    if (!isRendererSender(event) || !currentUrl) return false;
    const url = currentUrl;
    return await probeBackend(url) && currentUrl === url;
  });

  ipcMain.handle('auth:login', async (event, payload: unknown): Promise<LoginResult> => {
    if (!isRendererSender(event) || !session) {
      return { ok: false, error: '桌面渲染层未初始化' };
    }
    const data = (payload ?? {}) as { username?: unknown; secret?: unknown; remember?: unknown; serverUrl?: unknown };
    const username = typeof data.username === 'string' ? data.username.trim() : '';
    const secret = typeof data.secret === 'string' ? data.secret : '';
    if (username === '' || secret === '' || username.length > 128 || secret.length > 512) {
      return { ok: false, error: '请输入用户名和密码' };
    }
    if (data.serverUrl !== currentUrl || connecting) return { ok: false, error: '服务器地址已改变，请重新登录' };
    const active = session;
    if (!remembered.clear()) return { ok: false, error: '无法清除旧登录状态，请检查本机存储权限。' };
    const result = await active.login(username, secret);
    if (session !== active) return { ok: false, error: '服务器已切换，请重新登录' };
    if (result.ok) {
      startEventFeed();
      if (data.remember === true && !remembered.save(currentUrl, active.loginCookie)) {
        return { ...result, notice: '本机无法保存登录状态，下次启动需重新登录。' };
      }
    }
    return result;
  });

  ipcMain.handle('auth:register', async (event, payload: unknown) => {
    if (!isRendererSender(event) || !session) {
      return { ok: false, error: '桌面渲染层未初始化' };
    }
    const data = (payload ?? {}) as {
      code?: unknown; username?: unknown; password?: unknown;
      displayName?: unknown; email?: unknown; studentId?: unknown;
    };
    const code = typeof data.code === 'string' ? data.code.trim() : '';
    const username = typeof data.username === 'string' ? data.username.trim() : '';
    const password = typeof data.password === 'string' ? data.password : '';
    const displayName = typeof data.displayName === 'string' ? data.displayName.trim() : '';
    if (code === '' || username === '' || password === '') {
      return { ok: false, error: '请填写邀请码、用户名和密码' };
    }
    if (username.length > 64 || password.length > 512) {
      return { ok: false, error: '用户名或密码过长' };
    }
    const active = session;
    const result = await active.register({
      code,
      username,
      password,
      displayName: displayName || username,
      email: typeof data.email === 'string' ? data.email.trim() : undefined,
      studentId: typeof data.studentId === 'string' ? data.studentId.trim() : undefined,
    });
    if (session !== active) return { ok: false, error: '服务器已切换，请重试' };
    return result;
  });

  ipcMain.handle('auth:logout', async (event): Promise<{ ok: boolean }> => {
    if (!isRendererSender(event) || !session) {
      return { ok: false };
    }
    const previous = session;
    session = new ServerSession(currentUrl, certificateTrust());
    stopEventFeed();
    closeTerminals(previous);
    const cleared = remembered.clear();
    await previous.logout();
    if (!cleared) throw new Error('无法删除已保存的登录状态');
    return { ok: true };
  });

  ipcMain.handle(
    'api:request',
    async (event, payload: unknown) => {
      if (!isRendererSender(event) || !session) {
        return { status: 0, json: { error: 'forbidden' } };
      }
      const data = (payload ?? {}) as { path?: unknown; method?: unknown; body?: unknown };
      const requestPath = safeApiPath(data.path);
      if (!requestPath) {
        return { status: 0, json: { error: 'invalid_path' } };
      }
      const method =
        typeof data.method === 'string' && /^(GET|POST|PUT|PATCH|DELETE)$/i.test(data.method)
          ? data.method.toUpperCase()
          : 'GET';
      try {
        return await session.api(requestPath, { method, body: data.body });
      } catch (error) {
        return {
          status: 0,
          json: { error: 'network_error', message: describeError(error).message },
        };
      }
    },
  );

  ipcMain.handle('term:create', async (event, payload: unknown): Promise<{ sessionId?: string; error?: string }> => {
    if (!isRendererSender(event) || !session) {
      return { error: '桌面渲染层未初始化' };
    }
    const data = (payload ?? {}) as { host?: unknown; cols?: unknown; rows?: unknown };
    const host = typeof data.host === 'string' ? data.host.trim() : '';
    if (host === '') return { error: '请选择主机' };
    const cols = Number(data.cols);
    const rows = Number(data.rows);
    const active = session;
    const result = await active.terminalCreate(host, Number.isFinite(cols) ? cols : 100, Number.isFinite(rows) ? rows : 30);
    if (!result.sessionId) return result;
    const id = result.sessionId;
    if (session !== active) {
      void active.terminalClose(id).catch(() => {});
      return { error: '登录状态已改变' };
    }
    const stop = active.terminalStream(
      id,
      (chunk) => broadcast('term:data', { sessionId: id, data: chunk }),
      () => {
        terminalStops.delete(id);
        broadcast('term:end', { sessionId: id });
      },
    );
    terminalStops.set(id, stop);
    return { sessionId: id };
  });

  ipcMain.handle('term:input', async (event, payload: unknown): Promise<boolean> => {
    if (!isRendererSender(event) || !session) return false;
    const data = (payload ?? {}) as { sessionId?: unknown; data?: unknown };
    if (typeof data.sessionId !== 'string' || typeof data.data !== 'string') return false;
    return session.terminalInput(data.sessionId, data.data);
  });

  ipcMain.handle('term:resize', async (event, payload: unknown): Promise<boolean> => {
    if (!isRendererSender(event) || !session) return false;
    const data = (payload ?? {}) as { sessionId?: unknown; cols?: unknown; rows?: unknown };
    if (typeof data.sessionId !== 'string') return false;
    return session.terminalResize(data.sessionId, Number(data.cols) || 100, Number(data.rows) || 30);
  });

  ipcMain.handle('term:close', async (event, payload: unknown): Promise<boolean> => {
    if (!isRendererSender(event) || !session) return false;
    const data = (payload ?? {}) as { sessionId?: unknown };
    if (typeof data.sessionId !== 'string') return false;
    const stop = terminalStops.get(data.sessionId);
    if (stop) {
      stop();
      terminalStops.delete(data.sessionId);
    }
    await session.terminalClose(data.sessionId);
    return true;
  });

  ipcMain.handle('events:state', (event): { state: EventFeedState } => {
    if (!isTrustedSender(event)) {
      return { state: 'offline' };
    }
    return { state: eventFeedState };
  });

  ipcMain.handle('trust:list', (event): TrustedCertificateView[] => {
    if (!isTrustedSender(event)) {
      return [];
    }
    // Certificates accepted this run show up even when the save was rejected,
    // so the settings page matches what the client is actually trusting.
    return listCertificates(mergeSessionTrust(loadTrustStore(userDataDir), sessionCertificates));
  });

  // Forgetting a certificate is always safe: the next connection to that server
  // simply asks for confirmation again.
  ipcMain.handle('trust:forget', (event, origin: unknown): boolean => {
    if (!isTrustedSender(event) || typeof origin !== 'string' || origin === '') {
      return false;
    }
    const store = forgetCertificate(loadTrustStore(userDataDir), origin);
    sessionCertificates.delete(origin);
    trustSaveWarnings.delete(origin);
    return saveTrustStore(userDataDir, store);
  });

  // Switching servers reuses the same connect dialog the tray uses; the renderer
  // only asks for it, the main process owns the URL validation and reload.
  ipcMain.handle('server:switch', (event): boolean => {
    if (!isTrustedSender(event)) {
      return false;
    }
    void switchServer();
    return true;
  });
}

/**
 * Central-server liveness probe.
 *
 * `/healthz` returns 200 only while the HTTP stack is actually serving.
 * Requiring a 2xx avoids treating a proxy's 502/503 error page as healthy; the
 * overall deadline also covers DNS/TCP stalls that a socket timeout does not.
 */
async function probeBackend(url: string): Promise<boolean> {
  try {
    const response = await httpRequest(url.replace(/\/+$/, ''), '/healthz', new CookieJar(), {
      timeoutMs: 3_000,
      maxRedirects: 2,
      trust: certificateTrust(),
    });
    return response.status >= 200 && response.status < 300;
  } catch {
    return false;
  }
}

/** In-flight trust prompts, so a probe and a page load share one dialog. */
const pendingCertificatePrompts = new Map<string, Promise<boolean>>();

/**
 * Certificates accepted while the data directory rejects writes.
 *
 * Without this the user accepts the dialog, the save fails silently, and every
 * following request asks again. Keeping the decision in memory at least holds
 * for the rest of the run; the notice below says it will not survive a restart.
 */
const sessionCertificates = new Map<string, TrustedCertificate>();

/** Origins already told about a failed save, so the notice shows once. */
const trustSaveWarnings = new Set<string>();

/** Fingerprint trusted for `origin`, including this run's in-memory ones. */
function pinnedFingerprint(origin: string): string | null {
  const session = sessionCertificates.get(origin);
  if (session) {
    return session.fingerprint256;
  }
  return trustedFingerprint(loadTrustStore(userDataDir), origin);
}

/** Persists an accepted certificate, downgrading to in-memory when it cannot. */
function rememberAcceptedCertificate(origin: string, info: PeerCertificateInfo): void {
  const store = rememberCertificate(loadTrustStore(userDataDir), origin, info);
  if (saveTrustStore(userDataDir, store)) {
    sessionCertificates.delete(origin);
    return;
  }
  const entry = store.origins[origin];
  if (entry) {
    sessionCertificates.set(origin, entry);
  }
  if (trustSaveWarnings.has(origin)) {
    return;
  }
  trustSaveWarnings.add(origin);
  void dialog.showMessageBox({
    type: 'warning',
    buttons: ['知道了'],
    defaultId: 0,
    noLink: true,
    title: '证书信任未能保存',
    message: '已信任本次连接，但无法写入客户端配置目录。',
    detail: `重启客户端后会再次询问该证书。\n目录：${userDataDir}`,
  });
}

/**
 * Trust-on-first-use policy handed to the transport.
 *
 * The fingerprint is persisted per origin, so accepting a self-signed
 * certificate once is enough; a changed certificate always asks again.
 */
function certificateTrust(): TlsTrust {
  return {
    fingerprintFor: (origin) => pinnedFingerprint(origin),
    confirm: async (origin, info, previous) => {
      const accepted = await promptForCertificate(origin, info, previous);
      if (accepted) {
        // A certificate that could not be written to disk is still honoured for
        // this run, so the same dialog does not reappear on every request.
        rememberAcceptedCertificate(origin, info);
      }
      return accepted ? 'accept' : 'reject';
    },
  };
}

/** Shows the trust dialog once per (origin, fingerprint) pair. */
function promptForCertificate(
  origin: string,
  info: PeerCertificateInfo,
  previous: string | null,
): Promise<boolean> {
  const key = `${origin}#${normaliseFingerprint(info.fingerprint256)}`;
  const pending = pendingCertificatePrompts.get(key);
  if (pending) {
    return pending;
  }
  const task = showCertificateDialog(origin, info, previous).finally(() => {
    pendingCertificatePrompts.delete(key);
  });
  pendingCertificatePrompts.set(key, task);
  return task;
}

async function showCertificateDialog(
  origin: string,
  info: PeerCertificateInfo,
  previous: string | null,
): Promise<boolean> {
  const changed = previous !== null && previous !== info.fingerprint256;
  const details: string[] = [];
  if (changed) {
    details.push('该服务器此前使用过另一张证书，请确认服务器确实更换过证书。');
    details.push('');
  }
  details.push(
    `服务器：${origin}`,
    `证书主体：${info.subject || '（未提供）'}`,
    `签发者：${info.issuer || '（未提供）'}`,
    `SHA-256 指纹：${formatFingerprint(info.fingerprint256)}`,
    `有效期至：${info.validTo || '（未知）'}`,
    '',
    '仅当你能确认这是实验室自建服务端时才继续；确认后会记住该证书。',
  );
  try {
    const { response } = await dialog.showMessageBox({
      type: changed ? 'warning' : 'question',
      buttons: ['信任并继续', '取消'],
      defaultId: changed ? 1 : 0,
      cancelId: 1,
      noLink: true,
      title: changed ? '服务器证书已更换' : '首次连接到该服务器',
      message: changed ? '服务器出示的证书与之前不同' : '无法用系统证书库验证服务器身份',
      detail: details.join('\n'),
    });
    return response === 0;
  } catch {
    return false;
  }
}

/**
 * Applies the same trust policy to the embedded web version, which Chromium
 * validates on its own before any request reaches our code.
 */
function installCertificateVerifyProc(): void {
  try {
    electronSession.defaultSession.setCertificateVerifyProc((request, callback) => {
      let origin = '';
      try {
        origin = new URL(currentUrl).origin;
      } catch {
        origin = '';
      }
      if (origin === '') {
        callback(-3);
        return;
      }
      if (request.hostname !== new URL(origin).hostname) {
        callback(-3);
        return;
      }
      let fingerprint = '';
      try {
        fingerprint = fingerprintFromPem(request.certificate.data);
      } catch {
        fingerprint = '';
      }
      if (fingerprint === '') {
        callback(-3);
        return;
      }
      const pinned = pinnedFingerprint(origin);
      if (pinned !== null && pinned === fingerprint) {
        callback(0);
        return;
      }
      const certificate = request.certificate;
      const info: PeerCertificateInfo = {
        fingerprint256: fingerprint,
        subject: certificate.subjectName ?? '',
        issuer: certificate.issuerName ?? '',
        validFrom: certificate.validStart ? new Date(certificate.validStart * 1000).toISOString() : '',
        validTo: certificate.validExpiry ? new Date(certificate.validExpiry * 1000).toISOString() : '',
        subjectAltName: '',
      };
      void promptForCertificate(origin, info, pinned)
        .then((accepted) => {
          if (!accepted) {
            callback(-2);
            return;
          }
          rememberAcceptedCertificate(origin, info);
          callback(0);
        })
        .catch(() => callback(-2));
    });
  } catch (error) {
    // eslint-disable-next-line no-console
    console.warn(`[certificate] 无法安装证书校验钩子（忽略）：${String(error)}`);
  }
}

function promptForServer(initialUrl: string, error: string): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    let settled = false;
    const finish = (url: string | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      connectWin = null;
      resolve(url);
    };
    connectWin = showConnectWindow({
      parent: win,
      initialUrl,
      error,
      onSave: (url) => finish(url),
      onCancel: () => finish(null),
    });
  });
}

/**
 * Ask for a server address until `/healthz` answers, or the user cancels.
 * A saved-but-unreachable server opens the dialog with its address prefilled.
 */
async function ensureServer(
  initialUrl: string | null,
  initialError: string,
): Promise<string | null> {
  let candidate = initialUrl;
  let error = initialError;
  for (;;) {
    if (!candidate) {
      candidate = await promptForServer('', error);
      if (!candidate) {
        return null;
      }
      error = '';
    }
    if (await probeBackend(candidate)) {
      return candidate;
    }
    error = `无法连接 ${candidate}，请检查地址、网络或中心服务端是否已启动。`;
    candidate = await promptForServer(candidate, error);
    if (!candidate) {
      return null;
    }
    error = '';
  }
}

function readSavedServer(): { url: string | null; error: string } {
  try {
    const config = readClientConfig(userDataDir);
    return { url: config?.serverUrl ?? null, error: '' };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    recordCrash({ kind: 'client-config', message });
    return { url: null, error: `${message}。请重新输入中心服务器地址。` };
  }
}

async function switchServer(): Promise<void> {
  if (connecting) {
    return;
  }
  connecting = true;
  try {
    const entered = await promptForServer(remoteServerUrl ?? '', '');
    if (!entered) {
      return;
    }
    const serverUrl = await ensureServer(entered, '');
    if (!serverUrl) {
      return;
    }
    if (!remembered.clear()) throw new Error('无法清除旧登录状态，请检查本机存储权限。');
    writeClientConfig(userDataDir, serverUrl);
    remoteServerUrl = serverUrl;
    currentUrl = serverUrl;
    stopEventFeed();
    if (session) closeTerminals(session);
    startupNotice = '';
    session = new ServerSession(serverUrl, certificateTrust());
    migrateLoginItem(serverUrl);
    await loadRenderer();
    showWindow();
  } catch (error) {
    recordCrash({ kind: 'switch-server', message: describeError(error).message });
    dialog.showErrorBox('切换中心服务器失败', describeError(error).message);
  } finally {
    connecting = false;
  }
}

async function main(): Promise<void> {
  // No native application menu — the in-page title bar is the only chrome.
  Menu.setApplicationMenu(null);
  registerWindowControls();
  initClientDirs();

  const cli = resolveRemoteServerUrl(process.argv, process.env);
  if (cli.error) {
    dialog.showErrorBox('中心服务端地址无效', cli.error);
    app.quit();
    return;
  }

  const saved = readSavedServer();
  const serverUrl = cli.url ?? saved.url ?? LAB_SERVER;
  startupNotice = cli.url ? '' : saved.error;
  remembered = new RememberedSession(userDataDir, safeStorage);
  if (cli.url) {
    try { writeClientConfig(userDataDir, serverUrl); }
    catch { startupNotice = '无法保存中心服务器地址，请检查本机配置目录。'; }
  }
  currentUrl = serverUrl;
  remoteServerUrl = serverUrl;
  migrateLoginItem(serverUrl);

  // eslint-disable-next-line no-console
  console.log(`[remote] using central server ${serverUrl}`);
  if (serverUrl.startsWith('http:')) {
    const hostname = new URL(serverUrl).hostname;
    const loopback =
      hostname === '127.0.0.1' || hostname === '::1' || hostname === 'localhost';
    if (!loopback) {
      // eslint-disable-next-line no-console
      console.warn('[remote] 当前使用 HTTP，登录凭据在实验室内网明文传输；建议启用 HTTPS。');
    }
  }

  installCertificateVerifyProc();
  win = createWindow();
  createTray();
  initUpdater();
  session = new ServerSession(serverUrl, certificateTrust());
  const cookie = remembered.restore(serverUrl);
  if (cookie && !startupNotice) session.restoreLogin(cookie);
  registerRendererApi();
  // The renderer resolves the stored identity on boot; the stream opens then.

  await loadRenderer();
}

/** Pid recorded in Chromium's single-instance lock symlink, when readable. */
function readSingletonLockPid(): number | null {
  try {
    const lockPath = path.join(app.getPath('userData'), 'SingletonLock');
    return parseLockTarget(readlinkSync(lockPath));
  } catch {
    return null;
  }
}

/**
 * Take the single-instance lock, tolerating environments where it cannot be
 * created at all (restricted token: no SeCreateSymbolicLinkPrivilege).
 */
function singleInstanceRole(): SingleInstanceRole {
  let lockAcquired = false;
  try {
    lockAcquired = app.requestSingleInstanceLock();
  } catch {
    return 'degraded';
  }
  const role = decideSingleInstance({
    platform: process.platform,
    lockAcquired,
    lockPid: lockAcquired ? null : readSingletonLockPid(),
    selfPid: process.pid,
  });
  if (role === 'degraded') {
    // eslint-disable-next-line no-console
    console.warn(
      '[single-instance] 单实例锁不可用（受限令牌或残留锁），以单窗口模式继续启动',
    );
  }
  return role;
}

// Single-instance lock: a second launch focuses the existing window instead of
// opening another client.
if (singleInstanceRole() === 'secondary') {
  app.quit();
} else {
  installCrashHandlers();

  app.on('second-instance', (_event, commandLine) => {
    const requested = resolveRemoteServerUrl(commandLine, {});
    if (requested.error) {
      dialog.showErrorBox('中心服务端地址无效', requested.error);
    } else if (requested.url && currentUrl && !isSameOrigin(requested.url, currentUrl)) {
      dialog.showErrorBox(
        '客户端已在运行',
        `当前已连接 ${currentUrl}；如需切换到 ${requested.url}，请使用托盘中的“切换中心服务器”。`,
      );
    }
    showWindow();
  });

  app.on('render-process-gone', (_event, _webContents, details) => {
    recordCrash({
      kind: 'render-process-gone',
      message: `reason=${details.reason} exitCode=${details.exitCode}`,
    });
  });

  app.on('window-all-closed', () => {
    if (quitting) {
      app.quit();
      return;
    }
    if (!tray) {
      try {
        createTray();
      } catch {
        /* tray is best-effort */
      }
    }
  });

  app.on('activate', () => {
    showWindow();
  });

  app.on('before-quit', (event) => {
    quitting = true;
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    stopEventFeed();
    // Remote-only client: no backend to drain. Force the exit so a page
    // `beforeunload` handler cannot cancel 退出/update-install.
    event.preventDefault();
    app.exit(0);
  });

  app.whenReady().then(() => {
    main().catch((err) => {
      // eslint-disable-next-line no-console
      console.error('[main] failed to start:', err);
      app.quit();
    });
  });
}
