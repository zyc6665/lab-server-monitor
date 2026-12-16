/**
 * Renderer bridge for the remote-only desktop client.
 *
 * Exposes `window.desktopBridge` so the local renderer can use window controls,
 * the session API and electron-updater (through the `update:*` IPC channels
 * registered in `./updater.ts`). The same bridge also backs the local first-run
 * and switch-server dialog. Nothing from Node or Electron internals leaks to the
 * page.
 */
import { contextBridge, ipcRenderer } from 'electron';
import type { MemberNotice } from '../shared/member-notices';

function subscribe(channel: string, callback: (payload: unknown) => void): () => void {
  const listener = (_event: unknown, payload: unknown) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

/**
 * Session-backed data API for the native renderer.
 *
 * All requests are proxied by the main process, which owns the login cookie and
 * the CSRF token; the renderer never sees either.
 */
const terminal = {
  create: (host: string, cols: number, rows: number) =>
    ipcRenderer.invoke('term:create', { host, cols, rows }),
  input: (sessionId: string, data: string) => ipcRenderer.invoke('term:input', { sessionId, data }),
  resize: (sessionId: string, cols: number, rows: number) =>
    ipcRenderer.invoke('term:resize', { sessionId, cols, rows }),
  close: (sessionId: string) => ipcRenderer.invoke('term:close', { sessionId }),
  onData: (callback: (payload: unknown) => void) => subscribe('term:data', callback),
  onEnd: (callback: (payload: unknown) => void) => subscribe('term:end', callback),
};

const api = {
  identity: () => ipcRenderer.invoke('auth:identity'),
  login: (username: string, secret: string, remember: boolean, serverUrl: string) =>
    ipcRenderer.invoke('auth:login', { username, secret, remember, serverUrl }),
  register: (payload: unknown) => ipcRenderer.invoke('auth:register', payload),
  probe: () => ipcRenderer.invoke('server:probe'),
  logout: () => ipcRenderer.invoke('auth:logout'),
  request: (requestPath: string, init?: { method?: string; body?: unknown }) =>
    ipcRenderer.invoke('api:request', { path: requestPath, ...(init ?? {}) }),
  download: (kind: string) => ipcRenderer.invoke('api:download', kind),
  serverInfo: () => ipcRenderer.invoke('server:info'),
  trustedCertificates: () => ipcRenderer.invoke('trust:list'),
  forgetCertificate: (origin: string) => ipcRenderer.invoke('trust:forget', origin),
  switchServer: () => ipcRenderer.invoke('server:switch'),
};


contextBridge.exposeInMainWorld('desktopBridge', {
  isDesktop: true,
  memberNotice: (kind: MemberNotice) => ipcRenderer.invoke('member:notice', kind),
  windowAction: (action: 'minimize' | 'maximize' | 'close') =>
    ipcRenderer.invoke('window:action', action),
  checkForUpdate: (force?: boolean) => ipcRenderer.invoke('update:check', Boolean(force)),
  downloadUpdate: (payload?: unknown) => ipcRenderer.invoke('update:download', payload),
  installUpdate: (payload?: unknown) => ipcRenderer.invoke('update:install', payload),
  getUpdateStatus: () => ipcRenderer.invoke('update:state'),
  onUpdateStatus: (callback: (payload: unknown) => void) => subscribe('update:status', callback),
  saveServerUrl: (url: string) => ipcRenderer.invoke('client-config:save', url),
  cancelServerUrl: () => ipcRenderer.invoke('client-config:cancel'),
  api,
  terminal,
  events: {
    onEvent: (callback: (payload: unknown) => void) => subscribe('events:event', callback),
    onState: (callback: (payload: unknown) => void) => subscribe('events:state', callback),
    state: () => ipcRenderer.invoke('events:state'),
  },
});
