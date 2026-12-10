import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/storage/dpapi', () => ({
  dpapiAvailable: () => true,
  protect: (buffer: Buffer) => Buffer.from(buffer),
  unprotect: (buffer: Buffer) => Buffer.from(buffer),
  DpapiUnavailableError: class DpapiUnavailableError extends Error {},
}));

import { parseGpuInventory } from '../../src/collect/inventory';
import type { AppConfig } from '../../src/config/config';
import { buildScheduledTasks } from '../../src/runtime/wiring';
import {
  diffInventory,
  getFleetInventory,
  getInventoryBatches,
  saveInventory,
} from '../../src/storage/inventory';
import { createWebApp } from '../../src/web/app';
import { registerInventoryRoutes } from '../../src/web/routes/inventory';
import { setAdminPassword } from '../../src/web/routes/auth';
import type { SessionManager } from '../../src/web/session';
import { cleanupStorageTests, freshDb } from '../storage-helpers';

afterEach(cleanupStorageTests);

const CONFIG: AppConfig = {
  dbPath: '/tmp/inv.db',
  host: '127.0.0.1',
  port: 8080,
  dataDir: '',
  logDir: '',
  servers: [],
  appVersion: 'test',
};

describe('GPU inventory parser', () => {
  it('parses name, driver and memory rows', () => {
    const result = parseGpuInventory('NVIDIA A100-SXM4-80GB, 535.104.05, 81920\nNVIDIA RTX 4090, 550.54, 24564\n');
    expect(result.error).toBeNull();
    expect(result.items).toEqual([
      { kind: 'gpu', name: 'NVIDIA A100-SXM4-80GB', version: '535.104.05', detail: '显存 81920 MiB' },
      { kind: 'gpu', name: 'NVIDIA RTX 4090', version: '550.54', detail: '显存 24564 MiB' },
    ]);
  });

  it('reports tooling failures and ignores junk', () => {
    expect(parseGpuInventory('NVIDIA-SMI has failed because it could not communicate with the driver').error).toMatch(/failed/i);
    expect(parseGpuInventory('garbage\n').items).toEqual([]);
    expect(parseGpuInventory('').items).toEqual([]);
  });
});

describe('inventory storage and drift', () => {
  it('keeps batches, diffs by kind/name and reports version changes', () => {
    const { db } = freshDb();
    saveInventory(db, 'gpu-01', [
      { kind: 'gpu', name: 'A100', version: '535', detail: '80G' },
      { kind: 'gpu', name: 'V100', version: '470', detail: null },
    ], { now: '2026-12-01T00:00:00.000Z' });
    saveInventory(db, 'gpu-01', [
      { kind: 'gpu', name: 'A100', version: '550', detail: '80G' },
      { kind: 'gpu', name: 'H100', version: '550', detail: '80G' },
    ], { now: '2026-12-02T00:00:00.000Z' });

    const batches = getInventoryBatches(db, 'gpu-01', 2);
    expect(batches.map((batch) => batch.collected_at)).toEqual([
      '2026-12-02T00:00:00.000Z',
      '2026-12-01T00:00:00.000Z',
    ]);
    expect(diffInventory(batches[1].items, batches[0].items)).toEqual([
      { kind: 'gpu', name: 'A100', change: 'changed', from: '535', to: '550' },
      { kind: 'gpu', name: 'H100', change: 'added', from: null, to: '550' },
      { kind: 'gpu', name: 'V100', change: 'removed', from: '470', to: null },
    ]);
    expect(getFleetInventory(db)[0]).toMatchObject({ host_name: 'gpu-01', changes: expect.any(Array) });
  });
});

describe('inventory routes and task', () => {
  function buildApp() {
    const { db } = freshDb();
    setAdminPassword(db, { current: null, newPassword: 'password123', username: 'admin' });
    saveInventory(db, 'gpu-01', [{ kind: 'gpu', name: 'A100', version: '535', detail: null }]);
    const app = createWebApp({
      db,
      config: CONFIG,
      mountStatic: false,
      registerRoutes: (instance) => registerInventoryRoutes(instance, { db, appVersion: 'test' }),
    });
    const cookie = (app.locals.session as SessionManager).createCookie({
      logged_in: true,
      username: 'admin',
      role: 'admin',
      csrf_token: 't',
    });
    return { db, app, cookie };
  }

  it('serves the page and fleet/host APIs', async () => {
    const { app, cookie } = buildApp();
    const page = await request(app).get('/inventory').set('Cookie', cookie);
    expect(page.status).toBe(200);
    expect(page.text).toContain('资产清单');
    const fleet = await request(app).get('/api/inventory').set('Cookie', cookie);
    expect(fleet.body.hosts[0].items[0]).toMatchObject({ name: 'A100', version: '535' });
    const host = await request(app).get('/api/inventory/gpu-01').set('Cookie', cookie);
    expect(host.body.latest.items).toHaveLength(1);
    expect((await request(app).get('/api/inventory/nope').set('Cookie', cookie)).status).toBe(404);
  });

  it('registers a 6-hour inventory task that stores collected rows', async () => {
    const { db } = freshDb();
    const cfg: AppConfig = {
      ...CONFIG,
      servers: [
        {
          name: 'gpu-01',
          host: '10.0.0.1',
          user: 'root',
          auth_type: 'key',
          key_path: '/tmp/key',
          port: 22,
        } as AppConfig['servers'][number],
      ],
    };
    let calls = 0;
    const tasks = buildScheduledTasks({
      db,
      config: cfg,
      deps: {
        inventoryCollect: async (database, _config, _settings, now) => {
          calls += 1;
          saveInventory(database, 'gpu-01', [{ kind: 'gpu', name: 'A100', version: '550', detail: null }], { now });
          return 1;
        },
      },
    });
    const task = tasks.find((item) => item.name === 'inventory');
    expect(task?.intervalSeconds).toBe(21_600);
    expect(await task?.run()).toBe('inventory: 1 host(s) updated');
    expect(calls).toBe(1);
    expect(getInventoryBatches(db, 'gpu-01')[0].items[0].version).toBe('550');
  });
});
