import { afterEach, describe, expect, it } from 'vitest';

import {
  acknowledgeAlert,
  alertReadAt,
  alertReadsFor,
  assignAlert,
  getAlert,
  insertAlert,
  listAlertTimeline,
  listAlerts,
  markAlertRead,
  resolveAlert,
  setAlertNote,
} from '../../src/storage/alerts';
import { cleanupStorageTests, freshDb } from '../storage-helpers';

afterEach(cleanupStorageTests);

function seed(db: ReturnType<typeof freshDb>['db']): number {
  return insertAlert(db, {
    host_name: 'h1',
    category: 'cpu',
    severity: 'warning',
    title: 'CPU 高',
    message: 'cpu > 90',
    fingerprint: 'cpu:h1',
  }, { createdAt: '2026-01-01T00:00:00+00:00' });
}

describe('alert workflow storage', () => {
  it('assigns, acknowledges, notes and resolves one alert', () => {
    const { db } = freshDb();
    const id = seed(db);
    assignAlert(db, id, 'alice');
    expect(getAlert(db, id)?.assignee).toBe('alice');

    acknowledgeAlert(db, id, {
      by: 'admin',
      assignee: 'bob',
      note: '正在排查',
      now: new Date('2026-01-01T00:05:00.000Z'),
    });
    let row = getAlert(db, id);
    expect(row?.status).toBe('acknowledged');
    expect(row?.acknowledged_by).toBe('admin');
    expect(row?.assignee).toBe('bob');
    expect(row?.note).toBe('正在排查');
    expect(row?.ack_at).toContain('2026-01-01T00:05:00');

    setAlertNote(db, id, '已定位');
    row = getAlert(db, id);
    expect(row?.note).toBe('已定位');

    resolveAlert(db, id, { note: '重启服务后恢复', now: new Date('2026-01-01T01:00:00.000Z') });
    row = getAlert(db, id);
    expect(row?.status).toBe('resolved');
    expect(row?.resolved_at).toContain('2026-01-01T01:00:00');
    expect(row?.note).toBe('重启服务后恢复');
  });

  it('returns null for a missing alert and an empty timeline', () => {
    const { db } = freshDb();
    expect(getAlert(db, 999)).toBeNull();
    expect(listAlertTimeline(db, 999)).toEqual([]);
  });

  it('derives a workflow timeline from the row columns', () => {
    const { db } = freshDb();
    const id = seed(db);
    acknowledgeAlert(db, id, {
      by: 'admin',
      assignee: 'bob',
      now: new Date('2026-01-01T00:05:00.000Z'),
    });
    resolveAlert(db, id, { now: new Date('2026-01-01T01:00:00.000Z') });
    const timeline = listAlertTimeline(db, id);
    expect(timeline.map((entry) => entry.kind)).toEqual([
      'created',
      'assigned',
      'acknowledged',
      'resolved',
    ]);
    expect(timeline[2].actor).toBe('admin');
  });

  it('filters by assignee, category, host and time bounds', () => {
    const { db } = freshDb();
    const first = seed(db);
    const second = insertAlert(db, {
      host_name: 'h2',
      category: 'disk',
      severity: 'critical',
      title: '磁盘满',
      message: 'disk > 95',
      fingerprint: 'disk:h2',
    }, { createdAt: '2026-01-02T00:00:00+00:00' });
    assignAlert(db, first, 'alice');
    assignAlert(db, second, 'bob');

    expect(listAlerts(db, { assignee: 'alice' }).map((row) => row.id)).toEqual([first]);
    expect(listAlerts(db, { category: 'disk' }).map((row) => row.id)).toEqual([second]);
    expect(listAlerts(db, { host: 'h1' }).map((row) => row.id)).toEqual([first]);
    expect(
      listAlerts(db, {
        since: '2026-01-01T12:00:00+00:00',
        until: '2026-01-03T00:00:00+00:00',
      }).map((row) => row.id),
    ).toEqual([second]);
  });

  it('only acknowledges active alerts and never reopens resolved ones', () => {
    const { db } = freshDb();
    const id = seed(db);
    expect(acknowledgeAlert(db, id, { by: 'admin' })).toBe(true);
    // A second acknowledge is a no-op (already acknowledged, not active).
    expect(acknowledgeAlert(db, id, { by: 'admin' })).toBe(false);

    resolveAlert(db, id, {});
    expect(getAlert(db, id)?.status).toBe('resolved');
    // A stale acknowledge must not flip a resolved alert back to acknowledged.
    expect(acknowledgeAlert(db, id, { by: 'admin' })).toBe(false);
    const row = getAlert(db, id);
    expect(row?.status).toBe('resolved');
    expect(row?.resolved_at).toBeTruthy();
  });

  it('resolveAlert is idempotent for already-resolved alerts', () => {
    const { db } = freshDb();
    const id = seed(db);
    expect(resolveAlert(db, id, {})).toBe(true);
    expect(resolveAlert(db, id, {})).toBe(false);
  });

  it('marks a member read without changing workflow state', () => {
    const { db } = freshDb();
    const id = seed(db);
    expect(markAlertRead(db, id, 'zhangsan', new Date('2026-01-01T00:03:00.000Z'))).toBe(true);
    const row = getAlert(db, id);
    // Reading never acknowledges or escalates.
    expect(row?.status).toBe('active');
    expect(row?.ack_at).toBeNull();
    expect(row?.acknowledged_by).toBeNull();
    expect(alertReadAt(db, id, 'zhangsan')).toContain('2026-01-01T00:03:00');
    expect(alertReadAt(db, id, 'other')).toBeNull();
    expect(markAlertRead(db, 999, 'zhangsan')).toBe(false);
    expect([...alertReadsFor(db, 'zhangsan', [id, 999]).keys()]).toEqual([id]);
  });
});
