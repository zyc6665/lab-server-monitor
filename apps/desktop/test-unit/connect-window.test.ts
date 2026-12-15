import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  windows: [] as FakeWindow[],
  handlers: new Map<string, (event: unknown, payload?: unknown) => unknown>(),
  appIcon: { asset: 'new-brand-icon' },
}));

class FakeWebContents extends EventEmitter {}

class FakeWindow extends EventEmitter {
  webContents = new FakeWebContents();
  destroyed = false;
  visible = true;

  constructor(public readonly options: Record<string, unknown>) {
    super();
    state.windows.push(this);
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  isVisible(): boolean {
    return this.visible;
  }

  close(): void {
    this.destroyed = true;
    // Real BrowserWindow emits `closed` asynchronously; the reconnect flow
    // relies on the old window closing after the new dialog has registered.
    queueMicrotask(() => this.emit('closed'));
  }

  destroy(): void {
    this.close();
  }

  show(): void {
    this.visible = true;
  }

  async loadFile(): Promise<void> {}
}

vi.mock('electron', () => ({
  BrowserWindow: FakeWindow,
  ipcMain: {
    handle(channel: string, handler: (event: unknown, payload?: unknown) => unknown) {
      if (state.handlers.has(channel)) {
        throw new Error(`duplicate handler: ${channel}`);
      }
      state.handlers.set(channel, handler);
    },
    removeHandler(channel: string) {
      state.handlers.delete(channel);
    },
  },
}));
vi.mock('../src/main/icon', () => ({
  loadAppIcon: () => state.appIcon,
}));

const { showConnectWindow } = await import('../src/main/connect-window');

function eventFor(win: FakeWindow): { sender: FakeWebContents } {
  return { sender: win.webContents };
}

describe('connect window', () => {
  beforeEach(() => {
    state.windows.length = 0;
    state.handlers.clear();
  });

  it('validates the address in the main process before closing', () => {
    const onSave = vi.fn();
    const onCancel = vi.fn();
    const win = showConnectWindow({ onSave, onCancel });

    const save = state.handlers.get('client-config:save');
    expect(save).toBeTypeOf('function');
    expect(save?.(eventFor(win), 'file:///etc/passwd')).toEqual({
      ok: false,
      error: expect.stringContaining('http(s)'),
    });
    expect(onSave).not.toHaveBeenCalled();
    expect(win.isDestroyed()).toBe(false);
  });

  it('uses the application icon for the native server connection window', () => {
    showConnectWindow({ onSave: vi.fn(), onCancel: vi.fn() });
    expect(state.windows[0].options.icon).toBe(state.appIcon);
  });

  it('saves a normalised URL and closes the dialog', async () => {
    const onSave = vi.fn();
    const win = showConnectWindow({ onSave, onCancel: vi.fn() });
    const save = state.handlers.get('client-config:save');

    expect(save?.(eventFor(win), 'http://192.168.1.10:8080/')).toEqual({ ok: true });
    expect(onSave).toHaveBeenCalledWith('http://192.168.1.10:8080');
    await Promise.resolve();
    expect(win.isDestroyed()).toBe(true);
  });

  it('keeps the new dialog handlers when the old window closes late', async () => {
    const secondOnSave = vi.fn();
    const first = showConnectWindow({
      onSave: () => {
        // Simulate ensureServer() reopening the dialog after a failed probe.
        showConnectWindow({ onSave: secondOnSave, onCancel: vi.fn() });
      },
      onCancel: vi.fn(),
    });
    const firstSave = state.handlers.get('client-config:save');
    firstSave?.(eventFor(first), 'http://192.168.1.10:8080');

    await Promise.resolve();
    const secondSave = state.handlers.get('client-config:save');
    expect(secondSave).toBeTypeOf('function');
    expect(secondSave).not.toBe(firstSave);

    const second = state.windows[1];
    expect(secondSave?.(eventFor(second), 'http://192.168.1.11:8080')).toEqual({ ok: true });
    expect(secondOnSave).toHaveBeenCalledWith('http://192.168.1.11:8080');
  });

  it('ignores IPC from another renderer', () => {
    const onSave = vi.fn();
    const win = showConnectWindow({ onSave, onCancel: vi.fn() });
    const save = state.handlers.get('client-config:save');
    expect(save?.({ sender: new FakeWebContents() }, 'http://192.168.1.10:8080')).toEqual({
      ok: false,
      error: 'forbidden',
    });
    expect(onSave).not.toHaveBeenCalled();
    expect(win.isDestroyed()).toBe(false);
  });
});
