import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildMonthlyReport, previousMonthRange } from '../../src/report/monthly';
import { buildScheduledTasks } from '../../src/runtime/wiring';
import { saveSection } from '../../src/config/service';
import { recordReportRun } from '../../src/storage/report-runs';
import type { AppConfig } from '../../src/config/config';
import { cleanupStorageTests, freshDb } from '../storage-helpers';

afterEach(cleanupStorageTests);

const CONFIG: AppConfig = {
  dbPath: '/tmp/monthly.db',
  host: '127.0.0.1',
  port: 8080,
  dataDir: '',
  logDir: '',
  servers: [],
  appVersion: 'test',
};

function seedSummary(db: ReturnType<typeof freshDb>['db'], day: string) {
  db.prepare(
    `INSERT INTO host_daily_summary
       (day, host_name, tz, host, sample_count, success_count, cpu_sum, cpu_max,
        memory_pct_sum, disk_pct_sum, gpu_util_sum, gpu_util_max, updated_at)
     VALUES (?, 'gpu-01', 'UTC', '10.0.0.1:22', 10, 9, 450, 80, 500, 700, 300, 90, ?)`,
  ).run(day, `${day}T00:00:00.000Z`);
}

describe('monthly report', () => {
  it('aggregates the previous calendar month', () => {
    const { db } = freshDb();
    seedSummary(db, '2026-11-03');
    seedSummary(db, '2026-11-28');
    expect(previousMonthRange(new Date('2026-12-10T00:00:00.000Z'))).toEqual({
      start: '2026-11-01',
      end: '2026-11-30',
    });
    const report = buildMonthlyReport(db, { now: new Date('2026-12-10T00:00:00.000Z'), tz: 'UTC' });
    expect(report.subject).toContain('2026-11-01 ~ 2026-11-30');
    expect(report.hosts).toHaveLength(1);
    expect(report.hosts[0]).toMatchObject({ host_name: 'gpu-01', samples: 20, success: 18, cpu_avg: 45, cpu_max: 80 });
    expect(report.textBody).toContain('gpu-01');
    expect(report.htmlBody).toContain('<table');
  });

  it('sends once per month on the configured day/time', async () => {
    const { db } = freshDb();
    seedSummary(db, '2026-11-03');
    saveSection(db, 'report', { monthly: { enabled: true, day_of_month: 1, time: '09:00' } });
    const sent: unknown[] = [];
    const now = new Date(2026, 11, 1, 9, 5, 0);
    const tasks = buildScheduledTasks({
      db,
      config: CONFIG,
      deps: {
        now: () => now,
        sendReport: async (_smtp, message) => { sent.push(message); },
      },
    });
    const task = tasks.find((item) => item.name === 'monthly-report');
    expect(task?.intervalSeconds).toBe(3_600);
    // SMTP is not configured in a fresh DB.
    expect(await task?.run()).toBe('skipped: smtp not configured');
    saveSection(db, 'smtp', { host: 'smtp.example.com', from_addr: 'a@example.com', to_addrs: ['b@example.com'] });
    const enabledTasks = buildScheduledTasks({
      db,
      config: CONFIG,
      deps: { now: () => now, sendReport: async (_smtp, message) => { sent.push(message); } },
    });
    const enabled = enabledTasks.find((item) => item.name === 'monthly-report');
    expect(await enabled?.run()).toContain('sent monthly report');
    expect(sent).toHaveLength(1);
    expect(await enabled?.run()).toBe('skipped: already sent this month');
    recordReportRun(db, { kind: 'monthly', variant: 'monthly', status: 'sent' });
    expect((await enabled?.run())).toBe('skipped: already sent this month');
  });
});
