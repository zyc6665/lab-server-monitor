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
  update,
});
