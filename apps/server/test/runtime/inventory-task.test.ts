import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildScheduledTasks } from '../../src/runtime/wiring';
import type { AppConfig, HostConfig } from '../../src/config/config';
import { cleanupStorageTests, freshDb } from '../storage-helpers';

afterEach(cleanupStorageTests);

const HOST = {
  name: 'gpu-01',
  host: '10.0.0.1',
  user: 'root',
  auth_type: 'key',
  key_path: '/tmp/key',
  port: 22,
} as HostConfig;

const CONFIG: AppConfig = {
  dbPath: '/tmp/inventory.db',
  host: '127.0.0.1',
  port: 8080,
  dataDir: '',
  logDir: '',
  servers: [HOST],
  appVersion: 'test',
};

describe('inventory task', () => {
  it('runs every six hours when hosts are configured', async () => {
    const { db } = freshDb();
    const inventoryCollect = vi.fn(async () => 1);
    const tasks = buildScheduledTasks({ db, config: CONFIG, deps: { inventoryCollect } });
    const task = tasks.find((item) => item.name === 'inventory');
    expect(task?.intervalSeconds).toBe(21_600);
    expect(await task?.run()).toBe('inventory: 1 host(s) updated');
    expect(inventoryCollect).toHaveBeenCalledTimes(1);
  });

  it('is skipped without hosts', () => {
    const { db } = freshDb();
    const tasks = buildScheduledTasks({ db, config: { ...CONFIG, servers: [] } });
    expect(tasks.some((item) => item.name === 'inventory')).toBe(false);
  });
});
