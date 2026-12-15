import { afterEach, describe, expect, it } from 'vitest';

import {
  escalationDueAt,
  listDueEscalations,
  runAlertEscalation,
} from '../../src/alerts/escalation';
import type { NotifierProtocol } from '../../src/alerts/engine';
import { insertAlert, listAlerts } from '../../src/storage/alerts';
import { buildScheduledTasks } from '../../src/runtime/wiring';
import { saveSection } from '../../src/config/service';
import type { AppConfig } from '../../src/config/config';
import { cleanupStorageTests, freshDb } from '../storage-helpers';

afterEach(cleanupStorageTests);

const CONFIG = {
  enabled: true,
  escalation_enabled: true,
  escalation_critical_minutes: 15,
  escalation_warning_minutes: 60,
  escalation_assignee: 'oncall',
};

function seed(
  db: ReturnType<typeof freshDb>['db'],
  overrides: { severity?: string; createdAt?: string; slaDueAt?: string | null; ack?: boolean } = {},
): number {
  const id = insertAlert(
    db,
    {
      host_name: 'h1',
      category: 'system',
      severity: overrides.severity ?? 'critical',
      title: 'CPU 高',
      message: '95%',
      fingerprint: `system:h1:${Math.random()}`,
      reasons: [],
    },
    {
      createdAt: overrides.createdAt ?? '2026-01-01T00:00:00+00:00',
      slaDueAt:
        overrides.slaDueAt === undefined ? '2026-01-01T00:15:00+00:00' : overrides.slaDueAt,
    },
  );
  if (overrides.ack) {
    db.prepare("UPDATE alerts SET status = 'acknowledged', ack_at = ? WHERE id = ?").run(
      '2026-01-01T00:10:00+00:00',
      id,
    );
  }
  return id;
}

function notifier(): NotifierProtocol & { events: unknown[] } {
  const seen: unknown[] = [];
  return {
    events: seen,
    dispatch(event) {
      seen.push(event);
      return ['desktop'];
    },
  };
}

describe('alert escalation', () => {
  it('derives a deadline from created_at when sla_due_at is missing', () => {
    const row = {
      id: 1,
      created_at: '2026-01-01T00:00:00+00:00',
      severity: 'warning',
      sla_due_at: null,
    } as never;
    expect(escalationDueAt(row, { warningMinutes: 60 })?.toISOString()).toBe(
      '2026-01-01T01:00:00.000Z',
    );
  });

  it('escalates a due active alert exactly once and assigns it', async () => {
    const { db } = freshDb();
    const id = seed(db, { severity: 'warning' });
    const n = notifier();
    expect(
      await runAlertEscalation(db, CONFIG, n, { now: new Date('2026-01-01T00:20:00.000Z') }),
    ).toBe(1);
    expect(n.events).toHaveLength(1);
    const row = listAlerts(db, { status: 'active' }).find((item) => item.id === id);
    expect(row?.escalated_at).toBeTruthy();
    expect(row?.assignee).toBe('oncall');
    expect(row?.severity).toBe('critical');
    expect(listAlerts(db)).toMatchObject([{ id, notification_attempts: 1 }]);
    expect(db.prepare('SELECT COUNT(*) FROM alerts').pluck().get()).toBe(1);

    expect(
      await runAlertEscalation(db, CONFIG, n, { now: new Date('2026-01-01T00:30:00.000Z') }),
    ).toBe(0);
    expect(n.events).toHaveLength(1);
  });

  it('does not escalate acknowledged alerts or alerts before the deadline', async () => {
    const { db } = freshDb();
    seed(db, { ack: true });
    seed(db, { createdAt: '2026-01-01T00:00:00+00:00', slaDueAt: '2026-01-02T00:00:00+00:00' });
    expect(listDueEscalations(db, { now: new Date('2026-01-01T00:20:00.000Z') })).toEqual([]);
  });

  it('registers and runs the alert-escalate scheduler task', async () => {
    const { db } = freshDb();
    saveSection(db, 'alerts', { escalation_enabled: true });
    const config: AppConfig = {
      dbPath: '/tmp/e.db',
      host: '127.0.0.1',
      port: 8080,
      dataDir: '',
      logDir: '',
      servers: [],
      appVersion: 'test',
    };
    let called = 0;
    const tasks = buildScheduledTasks({
      db,
      config,
      deps: {
        now: () => new Date('2026-01-01T00:20:00.000Z'),
        escalateAlerts: async () => {
          called += 1;
          return 2;
        },
      },
    });
    const task = tasks.find((item) => item.name === 'alert-escalate');
    expect(task?.intervalSeconds).toBe(60);
    await task?.run();
    expect(called).toBe(1);
  });
});
