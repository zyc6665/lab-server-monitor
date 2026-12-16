import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..');
const read = (p: string) => readFileSync(path.join(root, p), 'utf8');

describe('renderer preload wiring', () => {
  it('main window loads the preload bundle with context isolation', () => {
    const main = read('src/main/main.ts');
    expect(main).toMatch(/preload:\s*path\.join\(__dirname,\s*'preload\.cjs'\)/);
    expect(main).toMatch(/contextIsolation:\s*true/);
    expect(main).toMatch(/sandbox:\s*true/);
  });

  it('main process never spawns a local backend', () => {
    const main = read('src/main/main.ts');
    expect(main).not.toContain('utilityProcess');
    expect(main).not.toContain('SERVERMONITOR_DESKTOP');
  });

  it('build script bundles preload and copies the connect page', () => {
    const build = read('scripts/build-main.mjs');
    expect(build).toContain("entryPoints: ['src/main/preload.ts']");
    expect(build).toContain("outfile: 'dist/preload.cjs'");
    expect(build).toContain("src/main/connect.html");
  });

  it('does not expose the removed page/notification IPC adapters', () => {
    const preload = read('src/main/preload.ts');
    expect(preload).not.toContain("ipcRenderer.invoke('notification:show'");
    expect(preload).not.toContain("ipcRenderer.invoke('web:open'");
    const main = read('src/main/main.ts');
    expect(main).not.toContain("ipcMain.handle('notification:show'");
    expect(main).not.toContain("ipcMain.handle('web:open'");
  });

  it('exposes the server event stream to the renderer', () => {
    const preload = read('src/main/preload.ts');
    expect(preload).toContain("subscribe('events:event'");
    expect(preload).toContain("subscribe('events:state'");
    expect(preload).toContain("ipcRenderer.invoke('events:state'");
    const main = read('src/main/main.ts');
    expect(main).toContain("broadcast('events:event'");
    expect(main).toContain('startEventFeed()');
    expect(main).toContain('stopEventFeed()');
  });

  it('lets the renderer open the switch-server dialog and drive updates', () => {
    const preload = read('src/main/preload.ts');
    expect(preload).toContain("ipcRenderer.invoke('server:switch'");
    expect(preload).toContain("ipcRenderer.invoke('update:check'");
    expect(preload).toContain("subscribe('update:status'");
    const main = read('src/main/main.ts');
    expect(main).toContain("ipcMain.handle('server:switch'");
    expect(main).toContain('void switchServer()');
    // Live update lifecycle changes must be pushed to the settings panel.
    expect(main).toContain("broadcast('update:status'");
  });

  it('exposes the trusted-certificate settings channels', () => {
    const preload = read('src/main/preload.ts');
    expect(preload).toContain("ipcRenderer.invoke('trust:list'");
    expect(preload).toContain("ipcRenderer.invoke('trust:forget'");
    expect(preload).toContain('trustedCertificates:');
    expect(preload).toContain('forgetCertificate:');
    const main = read('src/main/main.ts');
    expect(main).toContain("ipcMain.handle('trust:list'");
    expect(main).toContain("ipcMain.handle('trust:forget'");
    expect(main).toContain('mergeSessionTrust(loadTrustStore(userDataDir), sessionCertificates)');
    expect(main).toContain('forgetCertificate(loadTrustStore(userDataDir), origin)');
    // A rejected save must still be surfaced, not silently dropped.
    expect(main).toContain('证书信任未能保存');
  });

  it('preload exposes the desktopBridge updater API used by settings-update.js', () => {
    const preload = read('src/main/preload.ts');
    expect(preload).toContain("exposeInMainWorld('desktopBridge'");
    for (const key of ['checkForUpdate', 'downloadUpdate', 'installUpdate', 'getUpdateStatus', 'onUpdateStatus']) {
      expect(preload).toContain(key);
    }
    for (const ch of ['update:check', 'update:download', 'update:install', 'update:state', 'update:status']) {
      expect(preload).toContain(ch);
    }
  });

  it('exposes the invite-code self-registration bridge', () => {
    const preload = read('src/main/preload.ts');
    expect(preload).toContain("ipcRenderer.invoke('auth:register'");
    const main = read('src/main/main.ts');
    expect(main).toContain("ipcMain.handle('auth:register'");
    expect(main).toContain('.register(');
  });
});
