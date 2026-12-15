import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron';
import path from 'node:path';

import { loadAppIcon } from './icon';
import { normalizeServerUrl } from './lifecycle';

/**
 * Only one connect dialog exists at a time. Keeping the active window here lets
 * an older window's `closed` handler avoid removing the newer window's IPC
 * handlers (a failed probe closes and immediately reopens the dialog).
 */
let activeConnectWindow: BrowserWindow | null = null;

export interface ShowConnectWindowOptions {
  /** Parent window for the modal switch-server dialog. */
  parent?: BrowserWindow | null;
  initialUrl?: string;
  error?: string;
  /** Called after a valid address was entered; the window closes first. */
  onSave: (serverUrl: string) => void;
  /** Called when the user cancels or closes the window. */
  onCancel: () => void;
}

/**
 * Modal first-run / switch-server dialog.
 *
 * The page is local (`connect.html`) and only talks to the main process through
 * the preload bridge. The URL is validated in the main process as well, so a
 * compromised renderer cannot persist an arbitrary scheme.
 */
export function showConnectWindow(options: ShowConnectWindowOptions): BrowserWindow {
  // A modal child of a hidden/minimised window can be invisible on Windows.
  // When the user switches servers from the tray, show a normal dialog instead.
  const parent =
    options.parent && !options.parent.isDestroyed() && options.parent.isVisible()
      ? options.parent
      : undefined;
  const win = new BrowserWindow({
    width: 520,
    height: 430,
    resizable: false,
    minimizable: false,
    maximizable: false,
    modal: Boolean(parent),
    parent,
    show: false,
    autoHideMenuBar: true,
    title: '连接中心服务器',
    icon: loadAppIcon() ?? undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  let settled = false;

  const isThisWindow = (event: IpcMainInvokeEvent): boolean =>
    !win.isDestroyed() && event.sender === win.webContents;

  const onSave = (event: IpcMainInvokeEvent, raw: unknown): { ok: boolean; error?: string } => {
    if (!isThisWindow(event)) {
      return { ok: false, error: 'forbidden' };
    }
    if (typeof raw !== 'string') {
      return { ok: false, error: '请输入中心服务器地址' };
    }
    const normalized = normalizeServerUrl(raw);
    if (!normalized) {
      return { ok: false, error: '请输入有效的 http(s) 地址，例如 http://192.168.1.10:8080' };
    }
    settled = true;
    win.close();
    options.onSave(normalized);
    return { ok: true };
  };

  const onCancel = (event: IpcMainInvokeEvent): { ok: boolean } => {
    if (!isThisWindow(event)) {
      return { ok: false };
    }
    settled = true;
    win.close();
    options.onCancel();
    return { ok: true };
  };

  // A failed probe closes this dialog and opens a fresh one before the old
  // `closed` event fires. Replace the handlers now; the old window's `closed`
  // handler only tears down when it is still the active dialog.
  ipcMain.removeHandler('client-config:save');
  ipcMain.removeHandler('client-config:cancel');
  ipcMain.handle('client-config:save', onSave);
  ipcMain.handle('client-config:cancel', onCancel);
  activeConnectWindow = win;

  win.on('closed', () => {
    if (activeConnectWindow === win) {
      activeConnectWindow = null;
      ipcMain.removeHandler('client-config:save');
      ipcMain.removeHandler('client-config:cancel');
    }
    if (!settled) {
      settled = true;
      options.onCancel();
    }
  });
  // A missing/corrupt connect.html must not leave the app waiting forever on a
  // hidden window with no way to enter an address.
  win.webContents.on('did-fail-load', (_event, code, description) => {
    if (settled) {
      return;
    }
    settled = true;
    options.onCancel();
    win.destroy();
    // eslint-disable-next-line no-console
    console.error(`[connect] 连接页加载失败：${code} ${description}`);
  });

  win.once('ready-to-show', () => win.show());
  void win.loadFile(path.join(__dirname, 'connect.html'), {
    query: {
      url: options.initialUrl ?? '',
      error: options.error ?? '',
    },
  });
  return win;
}
