import { afterEach, describe, expect, it } from 'vitest';

import { buildScheduledTasks } from '../../src/runtime/wiring';
import { saveSection } from '../../src/config/service';
import type { AppConfig } from '../../src/config/config';
import type { AlertEvent } from '../../src/alerts/rules';
import { cleanupStorageTests, freshDb } from '../storage-helpers';

afterEach(cleanupStorageTests);

const CONFIG: AppConfig = {
  dbPath: '/tmp/cap.db',
  host: '127.0.0.1',
  port: 8080,
  dataDir: '',
  logDir: '',
  servers: [],
  appVersion: 'test',
};

describe('capacity-alert task', () => {
  it('processes forecasts and resolves missing capacity alerts', async () => {
    const { db } = freshDb();
    saveSection(db, 'alerts', { capacity_alert_enabled: true, capacity_alert_days: 7 });
    const processed: AlertEvent[][] = [];
    const resolved: string[][] = [];
    const tasks = buildScheduledTasks({
      db,
      config: CONFIG,
      deps: {
        alertEngine: {
          process(events) {
            processed.push(events);
            return events;
          },
          resolve_missing(host, fingerprints) {
            resolved.push([host, ...fingerprints]);
          },
        },
        capacityForecasts: async () => [
          {
            host_name: 'gpu-01',
            host: '10.0.0.1:22',
            metrics: [
              {
                key: 'disk',
                label: '磁盘',
                current: 82,
                slope_per_day: 1,
                days_to_threshold: 6,
                status: 'warning',
                threshold: 90,
              },
            ],
          },
          {
            host_name: 'gpu-02',
            host: '10.0.0.2:22',
            metrics: [
              {
                key: 'disk',
                label: '磁盘',
                current: 10,
                slope_per_day: 0,
                days_to_threshold: null,
                status: 'stable',
                threshold: 90,
              },
            ],
          },
        ],
      },
    });
    const task = tasks.find((item) => item.name === 'capacity-alert');
    expect(task?.intervalSeconds).toBe(21_600);
    await task?.run();
    expect(processed.flat().map((event) => event.fingerprint)).toEqual(['capacity:gpu-01:disk']);
    expect(resolved).toEqual([
      ['gpu-01', 'capacity:gpu-01:disk'],
      ['gpu-02'],
    ]);
  });
});
