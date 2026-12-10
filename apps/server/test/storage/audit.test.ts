import { afterEach, describe, expect, it } from 'vitest';

import { countAudit, listAudit, recordAudit } from '../../src/storage/audit';
import { cleanupStorageTests, freshDb } from '../storage-helpers';

afterEach(() => cleanupStorageTests());

function seed(db: ReturnType<typeof freshDb>['db'], count = 10): void {
  for (let index = 0; index < count; index += 1) {
    recordAudit(db, {
      actor: index % 2 === 0 ? 'alice' : 'bob',
      action: index % 3 === 0 ? 'POST /api/settings' : 'GET /api/overview',
      target: '/api/settings',
      ip: '127.0.0.1',
      at: `2026-01-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`,
      result: 'ok',
    });
  }
}

describe('audit storage', () => {
  it('paginates newest-first with limit and offset', () => {
    const { db } = freshDb();
    seed(db);
    const first = listAudit(db, { limit: 3, offset: 0 });
    const second = listAudit(db, { limit: 3, offset: 3 });
    expect(first.map((row) => row.at)).toEqual([
      '2026-01-10T00:00:00.000Z',
      '2026-01-09T00:00:00.000Z',
      '2026-01-08T00:00:00.000Z',
    ]);
    expect(second.map((row) => row.at)).toEqual([
      '2026-01-07T00:00:00.000Z',
      '2026-01-06T00:00:00.000Z',
      '2026-01-05T00:00:00.000Z',
    ]);
  });

  it('filters by actor and action and counts the same set', () => {
    const { db } = freshDb();
    seed(db);
    expect(countAudit(db, { actor: 'alice' })).toBe(5);
    expect(listAudit(db, { actor: 'alice' })).toHaveLength(5);
    expect(countAudit(db, { action: 'POST /api/settings' })).toBe(4);
  });

  it('applies from/to boundaries inclusively', () => {
    const { db } = freshDb();
    seed(db);
    const rows = listAudit(db, {
      since: '2026-01-03T00:00:00.000Z',
      until: '2026-01-05T00:00:00.000Z',
    });
    expect(rows.map((row) => row.at)).toEqual([
      '2026-01-05T00:00:00.000Z',
      '2026-01-04T00:00:00.000Z',
      '2026-01-03T00:00:00.000Z',
    ]);
    expect(countAudit(db, {
      since: '2026-01-03T00:00:00.000Z',
      until: '2026-01-05T00:00:00.000Z',
    })).toBe(3);
  });

  it('clamps invalid paging values and tolerates a missing table', () => {
    const { db } = freshDb();
    seed(db);
    expect(listAudit(db, { limit: 0, offset: -5 })).toHaveLength(1);
    expect(listAudit(db, { limit: 10_000 })).toHaveLength(10);
    const empty = freshDb().db;
    empty.exec('DROP TABLE audit_log');
    expect(listAudit(empty)).toEqual([]);
    expect(countAudit(empty)).toBe(0);
  });
});
