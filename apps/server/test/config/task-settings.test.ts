/**
 * Unit tests for the task config editor (`config/task-settings.ts`):
 * schedule normalization, next-run preview, versioned save with stale
 * concurrency detection, atomic rollback and preservation of unsubmitted
 * fields.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/storage/dpapi', () => ({
  dpapiAvailable: () => true,
  protect: (buffer: Buffer) => Buffer.from(buffer),
  unprotect: (buffer: Buffer) => Buffer.from(buffer),
  DpapiUnavailableError: class DpapiUnavailableError extends Error {},
}));

import type { AppConfig } from '../../src/config/config';
import { openDatabase } from '../../src/storage/db';
import { initSchema } from '../../src/storage/schema';
import { buildTaskCatalog } from '../../src/runtime/task-catalog';
import { buildScheduledTasks } from '../../src/runtime/wiring';
import { saveSection } from '../../src/config/service';
import {
  applyTaskConfig,
  nextRunsUtc,
  normalizeSchedule,
  TaskConfigError,
} from '../../src/config/task-settings';
import { saveAppSettings } from '../../src/storage/settings';
import { loadAppSettings } from '../../src/storage/settings';

const openDbs: Array<ReturnType<typeof openDatabase>> = [];
afterEach(() => {
  for (const db of openDbs.splice(0)) {
    try { db.close(); } catch { /* closed */ }
  }
});

/** Run a function and return the thrown value (or `null` when it succeeds). */
function catchError(fn: () => unknown): unknown {
  try {
    fn();
    return null;
  } catch (err) {
    return err;
  }
}

function memoryDb(): ReturnType<typeof openDatabase> {
  const db = openDatabase(':memory:');
  initSchema(db);
  openDbs.push(db);
  return db;
}

function config(): AppConfig {
  return {
    dbPath: ':memory:', host: '127.0.0.1', port: 0, dataDir: '', logDir: '',
    servers: [
      { name: 'a', address: 'a', group: 'lab' },
      { name: 'b', address: 'b', group: 'lab' },
    ],
    appVersion: 'test',
  } as AppConfig;
}

const FIXED_NOW = Date.UTC(2026, 11, 14, 2, 0, 0); // 周一 Asia/Shanghai 10:00

describe('normalizeSchedule', () => {
  it('accepts an interval schedule and clamps seconds to allowed range', () => {
    expect(normalizeSchedule({ kind: 'interval', interval_seconds: 900 }))
      .toMatchObject({ kind: 'interval', interval_seconds: 900 });
    expect(normalizeSchedule({ kind: 'interval', interval_seconds: 0 }))
      .toMatchObject({ kind: 'interval', interval_seconds: 60 });
  });

  it('rejects an unknown schedule kind', () => {
    expect(() => normalizeSchedule({ kind: 'fortnightly' }))
      .toThrow(TaskConfigError);
  });

  it('requires a valid HH:MM for daily/weekly/monthly', () => {
    expect(() => normalizeSchedule({ kind: 'daily', hhmm: '25:00' }))
      .toThrow(/HH:MM|时间/);
    expect(() => normalizeSchedule({ kind: 'weekly', weekday: 9, hhmm: '09:00' }))
      .toThrow(/weekday|星期/);
  });
});

describe('nextRunsUtc', () => {
  it('projects the next daily occurrence in the lab timezone', () => {
    const runs = nextRunsUtc({ kind: 'daily', hhmm: '09:00' }, 'Asia/Shanghai', new Date(FIXED_NOW), 3);
    expect(runs).toHaveLength(3);
    // FIXED_NOW is 10:00 Shanghai; today's 09:00 already passed → tomorrow.
    expect(new Date(runs[0]).toISOString()).toBe('2026-12-15T01:00:00.000Z');
    expect(new Date(runs[1]).toISOString()).toBe('2026-12-16T01:00:00.000Z');
    expect(new Date(runs[2]).toISOString()).toBe('2026-12-17T01:00:00.000Z');
  });

  it('projects weekly occurrences on the configured weekday', () => {
    const runs = nextRunsUtc({ kind: 'weekly', weekday: 4, hhmm: '16:00' }, 'Asia/Shanghai', new Date(FIXED_NOW), 3);
    // Friday 16:00 Shanghai = Friday 08:00 UTC. Mon 14th → Fri 18th.
    expect(new Date(runs[0]).toISOString()).toBe('2026-12-18T08:00:00.000Z');
    expect(new Date(runs[1]).toISOString()).toBe('2026-12-25T08:00:00.000Z');
  });

  it('projects monthly occurrences on day_of_month', () => {
    const runs = nextRunsUtc({ kind: 'monthly', day_of_month: 1, hhmm: '09:05' }, 'Asia/Shanghai', new Date(FIXED_NOW), 3);
    expect(new Date(runs[0]).toISOString()).toBe('2027-01-01T01:05:00.000Z');
    expect(new Date(runs[1]).toISOString()).toBe('2027-02-01T01:05:00.000Z');
  });

  it('returns interval projections from a fixed now', () => {
    const runs = nextRunsUtc({ kind: 'interval', interval_seconds: 3600 }, 'UTC', new Date(FIXED_NOW), 3);
    expect(runs).toHaveLength(3);
    expect(runs[1] - runs[0]).toBe(3_600_000);
  });
});

describe('applyTaskConfig — versioned save', () => {
  it('persists edited parameters into the ledger and bumps revision', () => {
    const db = memoryDb();
    const before = buildTaskCatalog(db, config());
    const save = applyTaskConfig(db, config(), 'collect', {
      revision: before.revision,
      enabled: true,
      schedule: { kind: 'interval', interval_seconds: 300 },
      parameters: { concurrency: 6 },
    }, 'admin');
    expect(save.revision).not.toBe(before.revision);
    const monitoring = loadAppSettings(db)['monitoring'];
    expect((monitoring as Record<string, unknown>)['concurrency']).toBe(6);
    const after = buildTaskCatalog(db, config());
    const collect = after.items.find((item) => item.name === 'collect');
    expect(collect?.schedule).toMatchObject({ interval_seconds: 300 });
  });

  it('rejects a stale revision with 409 conflict', () => {
    const db = memoryDb();
    const before = buildTaskCatalog(db, config());
    const input = {
      revision: before.revision,
      enabled: true,
      schedule: { kind: 'interval', interval_seconds: 300 },
      parameters: { concurrency: 6 },
    };
    applyTaskConfig(db, config(), 'collect', input, 'admin');
    const err = catchError(() => {
      applyTaskConfig(db, config(), 'collect', input, 'admin');
    });
    expect(err).toBeInstanceOf(TaskConfigError);
    expect((err as TaskConfigError).status).toBe(409);
    expect((err as TaskConfigError).code).toBe('stale_revision');
  });

  it('rejects an unknown parameter key with a validation error', () => {
    const db = memoryDb();
    const before = buildTaskCatalog(db, config());
    expect(() => applyTaskConfig(db, config(), 'collect', {
      revision: before.revision,
      schedule: { kind: 'interval', interval_seconds: 300 },
      parameters: { nope: 1 },
    }, 'admin')).toThrow(/nope|参数/);
  });

  it('preserves unsubmitted fields when saving a partial payload', () => {
    const db = memoryDb();
    const before = buildTaskCatalog(db, config());
    applyTaskConfig(db, config(), 'collect', {
      revision: before.revision,
      schedule: { kind: 'interval', interval_seconds: 300 },
      parameters: { concurrency: 6 },
    }, 'admin');
    const afterFirst = buildTaskCatalog(db, config());
    // Only concurrency changed; the default stage_retries stays untouched, and
    // the poll interval reflects the submitted schedule.
    const collect = afterFirst.items.find((item) => item.name === 'collect');
    expect(collect?.parameters.find((p) => p.key === 'concurrency')?.value).toBe(6);
    expect(collect?.parameters.find((p) => p.key === 'stage_retries')?.value).toBe(1);
    expect((loadAppSettings(db)['monitoring'] as Record<string, unknown>)['poll_interval_seconds']).toBe(300);
  });

  it('rolls back atomically when a nested section save fails', () => {
    const db = memoryDb();
    const before = buildTaskCatalog(db, config());
    // Force a failure: write a bad weekday into the weekly report so a new save
    // of a different task still succeeds, then save an out-of-range escalation
    // value that the section rejects.
    expect(() => applyTaskConfig(db, config(), 'alert-escalate', {
      revision: before.revision,
      schedule: { kind: 'interval', interval_seconds: 60 },
      parameters: { escalation_warning_minutes: -5 },
    }, 'admin')).toThrow();
    const after = loadAppSettings(db)['alerts'];
    const stored = after as Record<string, unknown> | undefined;
    expect(stored?.['escalation_warning_minutes']).toBeUndefined();
  });

  it('returns a fresh revision that the catalog reflects', () => {
    const db = memoryDb();
    const before = buildTaskCatalog(db, config());
    const saved = applyTaskConfig(db, config(), 'disk-poll', {
      revision: before.revision,
      schedule: { kind: 'interval', interval_seconds: 7200 },
      parameters: { use_sudo: false },
    }, 'admin');
    const after = buildTaskCatalog(db, config());
    expect(after.revision).toBe(saved.revision);
  });
});

describe('preview sanity', () => {
  it('does not persist when only previewing', () => {
    const db = memoryDb();
    const before = buildTaskCatalog(db, config());
    // nextRunsUtc is pure; the route handler that calls it must not write.
    const runs = nextRunsUtc({ kind: 'weekly', weekday: 4, hhmm: '16:00' }, 'Asia/Shanghai', new Date(FIXED_NOW), 3);
    expect(runs).toHaveLength(3);
    expect(db.prepare('SELECT COUNT(*) FROM config_history').pluck().get()).toBe(0);
    const after = buildTaskCatalog(db, config());
    expect(after.revision).toBe(before.revision);
  });
});

describe('task catalog schedule metadata', () => {
  it('marks all 14 built-in tasks as schedule_editable', () => {
    const db = memoryDb();
    const catalog = buildTaskCatalog(db, config());
    expect(catalog.items).toHaveLength(14);
    for (const item of catalog.items) {
      expect(item.schedule_editable).toBe(true);
    }
    const byName = new Map(catalog.items.map((item) => [item.name, item]));
    expect(byName.get('user-scan')?.schedule.kind).toBe('interval');
    expect(byName.get('storage-sample')?.schedule).toMatchObject({ kind: 'daily', hhmm: '00:00' });
  });

  it('persists and wires schedules for previously fixed interval tasks', () => {
    const db = memoryDb();
    const cfg = config();
    const targets: Array<[string, number]> = [
      ['inventory', 43_200],
      ['account-lifecycle', 7_200],
      ['alert-delivery-retry', 180],
      ['alert-escalate', 300],
      ['capacity-alert', 14_400],
      ['prune', 10_800],
    ];
    for (const [name, seconds] of targets) {
      const before = buildTaskCatalog(db, cfg);
      applyTaskConfig(db, cfg, name, {
        revision: before.revision,
        schedule: { kind: 'interval', interval_seconds: seconds },
      }, 'admin');
    }

    // Saving legacy monitoring settings must not wipe custom task_schedules.
    saveSection(db, 'monitoring', { concurrency: 6 });

    const after = buildTaskCatalog(db, cfg);
    const byName = new Map(after.items.map((item) => [item.name, item]));
    const scheduled = buildScheduledTasks({ db, config: cfg });
    const liveByName = new Map(scheduled.map((task) => [task.name, task]));

    for (const [name, seconds] of targets) {
      expect(byName.get(name)?.schedule.interval_seconds).toBe(seconds);
      expect(liveByName.get(name)?.intervalSeconds).toBe(seconds);
    }
  });

  it('persists and wires storage-sample daily schedule', () => {
    const db = memoryDb();
    const cfg = config();
    const before = buildTaskCatalog(db, cfg);
    applyTaskConfig(db, cfg, 'storage-sample', {
      revision: before.revision,
      schedule: { kind: 'daily', hhmm: '03:15' },
    }, 'admin');

    const after = buildTaskCatalog(db, cfg);
    const item = after.items.find((entry) => entry.name === 'storage-sample');
    expect(item?.schedule).toMatchObject({ kind: 'daily', hhmm: '03:15', label: '每天 03:15' });

    const scheduled = buildScheduledTasks({ db, config: cfg });
    const live = scheduled.find((task) => task.name === 'storage-sample');
    expect(live?.calendar).toEqual({ kind: 'daily', hhmm: '03:15' });
  });

  it('persists and wires backup daily, weekly and off schedules without corrupting backup_schedule', () => {
    const db = memoryDb();
    const cfg = config();

    // 1. Enable weekly backup on Sunday (weekday=6) at 03:30.
    const rev1 = buildTaskCatalog(db, cfg).revision;
    applyTaskConfig(db, cfg, 'backup', {
      revision: rev1,
      enabled: true,
      schedule: { kind: 'weekly', weekday: 6, hhmm: '03:30' },
      parameters: { backup_keep: 14 },
    }, 'admin');
    const afterWeekly = buildTaskCatalog(db, cfg).items.find((entry) => entry.name === 'backup');
    expect(afterWeekly?.enabled).toBe(true);
    expect(afterWeekly?.schedule).toMatchObject({ kind: 'weekly', weekday: 6, hhmm: '03:30', label: '每周日 03:30' });
    const liveWeekly = buildScheduledTasks({ db, config: cfg }).find((task) => task.name === 'backup');
    expect(liveWeekly?.calendar).toEqual({ kind: 'weekly', weekday: 6, hhmm: '03:30' });

    // 2. Switch to daily at 01:45.
    const rev2 = buildTaskCatalog(db, cfg).revision;
    applyTaskConfig(db, cfg, 'backup', {
      revision: rev2,
      enabled: true,
      schedule: { kind: 'daily', hhmm: '01:45' },
    }, 'admin');
    const afterDaily = buildTaskCatalog(db, cfg).items.find((entry) => entry.name === 'backup');
    expect(afterDaily?.schedule).toMatchObject({ kind: 'daily', hhmm: '01:45', label: '每天 01:45' });
    const liveDaily = buildScheduledTasks({ db, config: cfg }).find((task) => task.name === 'backup');
    expect(liveDaily?.calendar).toEqual({ kind: 'daily', hhmm: '01:45' });

    // 3. Disable backup -> backup_schedule becomes 'off', task omitted from scheduler, saved time retained.
    const rev3 = buildTaskCatalog(db, cfg).revision;
    applyTaskConfig(db, cfg, 'backup', {
      revision: rev3,
      enabled: false,
      schedule: { kind: 'off' },
    }, 'admin');
    const afterOff = buildTaskCatalog(db, cfg).items.find((entry) => entry.name === 'backup');
    expect(afterOff?.enabled).toBe(false);
    expect(afterOff?.schedule).toMatchObject({ kind: 'off', hhmm: '01:45', weekday: 6 });
    expect((loadAppSettings(db)['monitoring'] as Record<string, unknown>)['backup_schedule']).toBe('off');
    expect(buildScheduledTasks({ db, config: cfg }).some((task) => task.name === 'backup')).toBe(false);
  });

  it('keeps task catalog defaults and bounds synced with SETTINGS_SCHEMA', () => {
    const db = memoryDb();
    const cfg = config();
    const byName = new Map(buildTaskCatalog(db, cfg).items.map((item) => [item.name, item]));
    const fieldOf = (taskName: string, key: string) =>
      byName.get(taskName)?.parameters.find((param) => param.key === key);

    expect(fieldOf('user-scan', 'scan_interval_seconds')).toMatchObject({ default: 3600, min: 300, max: 86400 });
    expect(fieldOf('user-scan', 'usage_interval_seconds')).toMatchObject({ default: 259200, min: 3600, max: 604800 });
    expect(fieldOf('user-scan', 'usage_timeout_seconds')).toMatchObject({ default: 0, min: 0, max: 604800 });
    expect(fieldOf('user-scan', 'command_timeout')).toMatchObject({ default: 120, min: 10, max: 600 });

    expect(fieldOf('collect', 'concurrency')).toMatchObject({ default: 8 });
    expect(fieldOf('collect', 'stage_retries')).toMatchObject({ default: 1, min: 0, max: 3 });

    expect(fieldOf('alert-escalate', 'escalation_warning_minutes')).toMatchObject({ default: 60, min: 1, max: 10080 });
    expect(fieldOf('alert-escalate', 'escalation_critical_minutes')).toMatchObject({ default: 15, min: 1, max: 1440 });
    expect(fieldOf('capacity-alert', 'capacity_alert_days')).toMatchObject({ default: 7, min: 1, max: 90 });

    expect(fieldOf('prune', 'retention_days')).toMatchObject({ default: 90 });
    expect(fieldOf('prune', 'host_metrics_max_points')).toMatchObject({ default: 100, min: 10, max: 10000 });
    expect(fieldOf('prune', 'alert_history_retention_days')).toMatchObject({ default: 30, min: 1, max: 3650 });
  });

  it('rejects out-of-range user-scan schedule intervals per SETTINGS_SCHEMA', () => {
    const db = memoryDb();
    const cfg = config();
    const rev = buildTaskCatalog(db, cfg).revision;
    expect(() => applyTaskConfig(db, cfg, 'user-scan', {
      revision: rev,
      schedule: { kind: 'interval', interval_seconds: 120 },
    }, 'admin')).toThrow(/300/);
    expect(() => applyTaskConfig(db, cfg, 'user-scan', {
      revision: rev,
      schedule: { kind: 'interval', interval_seconds: 100_000 },
    }, 'admin')).toThrow(/86400/);
  });
});