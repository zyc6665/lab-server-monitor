import { expect, it } from 'vitest';
import { openDatabase } from '../../src/storage/db';
import { initSchema } from '../../src/storage/schema';
import { LiveWindow, parseFrame } from '../../src/runtime/telemetry';
import { captureEvidence, LiveStats, resourceReport } from '../../src/runtime/live-stats';
import { generateWeeklyReport } from '../../src/report/assemble';

it('measures hourly coverage independently of validity across rate changes and restarts', () => {
  const db = openDatabase(':memory:');
  initSchema(db);
  const live = new LiveWindow();
  const start = Date.UTC(2026, 11, 15, 10);
  for (const interval of [1000, 5000]) {
    const stats = new LiveStats(db);
    const offset = interval === 1000 ? 0 : 900000;
    for (let elapsed = 0; elapsed < 900000; elapsed += interval) {
      const time = start + offset + elapsed;
      const frame = parseFrame(JSON.stringify({sampled_at: time, cpu: 1, memory: 2, interval_ms: interval, gpus: []}));
      stats.observe(live.append('lab', frame, time), 0);
    }
    stats.flush(start + offset + 900000);
  }
  const [report] = resourceReport(db, start + 3600000).completed_day;
  expect(report.timeline.at(-1)).toBe(100);
  expect(report.coverage.at(-1)).toBe(50);
  expect(report.coverage.at(-2)).toBeNull();
  db.close();
});

it('continues accumulating coverage when a migrated hourly row is NULL', () => {
  const db = openDatabase(':memory:');
  initSchema(db);
  const start = Date.UTC(2026, 11, 15, 10);
  db.prepare(`INSERT INTO live_hourly (
    hour, host, samples, valid, expected, reconnects, lag_sum, cpu_sum, cpu_count,
    gpu_sum, gpu_count, power_sum, power_count, max_temp, covered_ms
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`).run(
    start, 'lab', 1, 1, 1, 0, 0, 10, 1, 0, 0, 0, 0, null,
  );
  const stats = new LiveStats(db);
  const live = new LiveWindow();
  const at = start + 1_000;
  const frame = parseFrame(JSON.stringify({ sampled_at: at, cpu: 10, memory: 20, interval_ms: 1000, gpus: [] }));
  stats.observe(live.append('lab', frame, at), 0);
  stats.flush(at);

  const [report] = resourceReport(db, start + 3_600_000).completed_day;
  expect(report.coverage.at(-1)).toBeCloseTo(1_000 / 3_600_000 * 100);
  db.close();
});

it('separates missing hours from valid samples, excluding the current partial hour', () => {
  const db = openDatabase(':memory:');
  initSchema(db);
  const now = Date.UTC(2026, 11, 15, 10, 30);
  const hour = 3_600_000;
  const stats = new LiveStats(db);
  const live = new LiveWindow();
  for (const offset of [25, 24, 2, 0]) {
    const at = now - offset * hour;
    stats.observe(live.append('lab', parseFrame(JSON.stringify({sampled_at: at, cpu: 10, memory: 20, gpus: []})), at), 0);
    stats.detach('lab');
  }
  stats.flush(now);
  expect(resourceReport(db, now).completed_day).toMatchObject([{ host: 'lab', hours: 2, valid: 2, expected: 2,
    timeline: [100, ...Array(21).fill(null), 100, null] }]);
  db.close();
});

it('does not interrupt alert delivery when evidence storage is unavailable', () => {
  const db = openDatabase(':memory:');
  const live = new LiveWindow();
  live.append('lab', parseFrame(JSON.stringify({ sampled_at: Date.now(), cpu: 45, memory: 30, gpus: [] })));
  expect(() => captureEvidence(db, live, 'lab', 'incident')).not.toThrow();
  db.close();
});

it('counts gaps, summarizes rather than storing frames, and requires repeated healthy job absence', () => {
  const db = openDatabase(':memory:');
  initSchema(db);
  const stats = new LiveStats(db);
  const window = new LiveWindow();
  const now = Date.UTC(2026, 11, 14);
  const job = { uuid: 'gpu', pid: 3, user: 'local', used_mb: 50 };
  const push = (seconds: number, jobs?: typeof job[]) => {
    const received = now + seconds * 1000;
    const point = window.append('lab', parseFrame(JSON.stringify({ sampled_at: received - 12, jobs,
      jobs_quality: jobs ? 'ok' : 'error', cpu: 10, memory: 20, source: 'nvml',
      gpus: [{ index: 0, uuid: 'gpu', util: 40, temperature: 62, power_w: 50, used_mb: 50, total_mb: 100 }],
    })), received);
    stats.observe(point, 1);
    stats.flush(received);
  };
  push(0, [job]);
  push(10);
  push(20, []);
  expect(db.prepare('SELECT ended FROM live_job_history').pluck().get()).toBeNull();
  push(30, []);
  expect(db.prepare('SELECT ended FROM live_job_history').pluck().get()).toBe(now + 30_000);
  expect(db.prepare('SELECT COUNT(*) FROM live_hourly').pluck().get()).toBe(1);
  const report = resourceReport(db, now + 30000);
  expect(report.week[0]).toMatchObject({ host: 'lab', gpu: 40, max_temp: 62, samples: 4, power: 50 });
  expect(report.day[0]).toMatchObject({ valid: 4, expected: 31, lag_ms: 12 });
  expect(generateWeeklyReport(db, { referenceDate: '2026-12-21', tz: 'Asia/Shanghai' }).resources).toContain('50 W');
  stats.flush(now + 60000);
  expect(resourceReport(db, now + 60000).day[0]).toMatchObject({ valid: 4, expected: 59 });
  stats.detach('lab');
  stats.flush(now + 32 * 86400000);
  expect(resourceReport(db, now + 32 * 86400000).week).toEqual([]);
  expect(db.prepare('SELECT COUNT(*) FROM live_job_history').pluck().get()).toBe(0);
  db.close();
});
