/**
 * Renderer bridge for the remote-only desktop client.
 *
 * Exposes `window.desktopBridge` so the central server's pages can use window
 * controls, desktop notifications and electron-updater (through the `update:*`
 * IPC channels registered in `./updater.ts`). The same bridge also backs the
 * local first-run/switch-server dialog. Nothing from Node or Electron internals
 * leaks to the page.
 */
import { contextBridge, ipcRenderer } from 'electron';

function subscribe(channel: string, callback: (payload: unknown) => void): () => void {
  const listener = (_event: unknown, payload: unknown) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

const update = {
  check: (force?: boolean) => ipcRenderer.invoke('update:check', Boolean(force)),
  download: () => ipcRenderer.invoke('update:download'),
  install: () => ipcRenderer.invoke('update:install'),
  onStatus: (callback: (payload: unknown) => void) => subscribe('update:status', callback),
};

/**
 * Session-backed data API for the native renderer.
 *
 * All requests are proxied by the main process, which owns the login cookie and
 * the CSRF token; the renderer never sees either.
 */
const api = {
  identity: () => ipcRenderer.invoke('auth:identity'),
  login: (username: string, secret: string, remember: boolean, serverUrl: string) =>
    ipcRenderer.invoke('auth:login', { username, secret, remember, serverUrl }),
  probe: () => ipcRenderer.invoke('server:probe'),
  logout: () => ipcRenderer.invoke('auth:logout'),
  request: (requestPath: string, init?: { method?: string; body?: unknown }) =>
    ipcRenderer.invoke('api:request', { path: requestPath, ...(init ?? {}) }),
  download: (kind: string) => ipcRenderer.invoke('api:download', kind),
  serverInfo: () => ipcRenderer.invoke('server:info'),
  openWebPage: (pagePath: string) => ipcRenderer.invoke('web:open', pagePath),
  terminal: {
    create: (host: string, cols: number, rows: number) =>
      ipcRenderer.invoke('term:create', { host, cols, rows }),
    input: (sessionId: string, data: string) => ipcRenderer.invoke('term:input', { sessionId, data }),
    resize: (sessionId: string, cols: number, rows: number) =>
      ipcRenderer.invoke('term:resize', { sessionId, cols, rows }),
    close: (sessionId: string) => ipcRenderer.invoke('term:close', { sessionId }),
    onData: (callback: (payload: unknown) => void) => subscribe('term:data', callback),
    onEnd: (callback: (payload: unknown) => void) => subscribe('term:end', callback),
  },
  trustedCertificates: () => ipcRenderer.invoke('trust:list'),
  forgetCertificate: (origin: string) => ipcRenderer.invoke('trust:forget', origin),
  switchServer: () => ipcRenderer.invoke('server:switch'),
};


contextBridge.exposeInMainWorld('desktopBridge', {
  isDesktop: true,
  windowAction: (action: 'minimize' | 'maximize' | 'close') =>
    ipcRenderer.invoke('window:action', action),
  checkForUpdate: (force?: boolean) => ipcRenderer.invoke('update:check', Boolean(force)),
  downloadUpdate: (payload?: unknown) => ipcRenderer.invoke('update:download', payload),
  installUpdate: (payload?: unknown) => ipcRenderer.invoke('update:install', payload),
  onUpdateStatus: (callback: (payload: unknown) => void) => subscribe('update:status', callback),
  notify: (title: string, message: string) =>
    ipcRenderer.invoke('notification:show', { title, body: message }),
  saveServerUrl: (url: string) => ipcRenderer.invoke('client-config:save', url),
  cancelServerUrl: () => ipcRenderer.invoke('client-config:cancel'),
  api,
  terminal: api.terminal,
  update,
  events: {
    onEvent: (callback: (payload: unknown) => void) => subscribe('events:event', callback),
    onState: (callback: (payload: unknown) => void) => subscribe('events:state', callback),
    state: () => ipcRenderer.invoke('events:state'),
  },
});
