import { afterEach, describe, expect, it } from 'vitest';

import { openDatabase } from '../src/storage/db';
import { initSchema } from '../src/storage/schema';
import {
  clearDeliveryRetry,
  latestFailuresByAlert,
  listDeliveryFailures,
  listDeliveryRetries,
  pruneDeliveryFailures,
  pruneDeliveryRetries,
  recordDeliveryFailure,
  scheduleDeliveryRetry,
} from '../src/storage/alert-delivery';
import { insertAlert } from '../src/storage/alerts';

const STRICT_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}\+00:00$/;

const open = (): ReturnType<typeof openDatabase> => {
  const db = openDatabase(':memory:');
  initSchema(db);
  return db;
};

let db: ReturnType<typeof openDatabase> | null = null;

afterEach(() => {
  if (db) {
    db.close();
    db = null;
  }
});

function seedAlert(handle: ReturnType<typeof openDatabase>, host = 'gpu-01'): number {
  return insertAlert(handle, {
    host_name: host,
    category: 'cpu',
    severity: 'warning',
    title: 'cpu high',
    message: 'cpu usage above threshold',
    fingerprint: `cpu:${host}:${Math.random()}`,
  });
}

describe('alert-delivery storage', () => {
  it('records a failure and lists it with camelCase fields', () => {
    db = open();
    const alertId = seedAlert(db);

    const id = recordDeliveryFailure(db, {
      alertId,
      channel: 'email',
      target: 'ops@example.test',
      error: 'smtp timeout',
    });
    expect(id).toBeGreaterThan(0);

    const rows = listDeliveryFailures(db, { alertId });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      id,
      alertId,
      channel: 'email',
      target: 'ops@example.test',
      error: 'smtp timeout',
      at: expect.stringMatching(STRICT_ISO) as unknown as string,
    });
  });

  it('stores a null target when the channel has none', () => {
    db = open();
    const alertId = seedAlert(db);

    recordDeliveryFailure(db, { alertId, channel: 'desktop', error: 'bridge missing' });
    const [row] = listDeliveryFailures(db, { alertId });
    expect(row.channel).toBe('desktop');
    expect(row.target).toBeNull();
  });

  it('filters by alert id and orders newest first', () => {
    db = open();
    const first = seedAlert(db, 'gpu-01');
    const second = seedAlert(db, 'gpu-02');

    recordDeliveryFailure(
      db,
      { alertId: first, channel: 'email', error: 'old' },
      { at: '2026-01-01T00:00:00.000000+00:00' },
    );
    recordDeliveryFailure(
      db,
      { alertId: first, channel: 'webhook', error: 'new' },
      { at: '2026-01-02T00:00:00.000000+00:00' },
    );
    recordDeliveryFailure(db, { alertId: second, channel: 'email', error: 'other' });

    const rows = listDeliveryFailures(db, { alertId: first });
    expect(rows).toHaveLength(2);
    expect(rows[0].error).toBe('new');
    expect(rows[1].error).toBe('old');

    const all = listDeliveryFailures(db);
    expect(all).toHaveLength(3);
  });

  it('honours and clamps the limit', () => {
    db = open();
    const alertId = seedAlert(db);
    for (let index = 0; index < 5; index += 1) {
      recordDeliveryFailure(db, { alertId, channel: 'email', error: `e${index}` });
    }
    expect(listDeliveryFailures(db, { limit: 2 })).toHaveLength(2);
    expect(listDeliveryFailures(db, { limit: 0 })).toHaveLength(1);
    expect(listDeliveryFailures(db, { limit: -5, alertId })).toHaveLength(1);
  });

  it('prunes failures older than the given window', () => {
    db = open();
    const alertId = seedAlert(db);
    const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    const fresh = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000);
    recordDeliveryFailure(db, { alertId, channel: 'email', error: 'old' }, { at: old });
    recordDeliveryFailure(db, { alertId, channel: 'email', error: 'fresh' }, { at: fresh });

    expect(pruneDeliveryFailures(db, 30)).toBe(1);
    const remaining = listDeliveryFailures(db, { alertId });
    expect(remaining.map((row) => row.error)).toEqual(['fresh']);
  });

  it('returns the newest failure per alert as a map', () => {
    db = open();
    const first = seedAlert(db, 'gpu-01');
    const second = seedAlert(db, 'gpu-02');
    recordDeliveryFailure(
      db,
      { alertId: first, channel: 'email', error: 'older' },
      { at: '2026-01-01T00:00:00.000000+00:00' },
    );
    recordDeliveryFailure(
      db,
      { alertId: first, channel: 'webhook', error: 'newer' },
      { at: '2026-01-03T00:00:00.000000+00:00' },
    );
    recordDeliveryFailure(db, { alertId: second, channel: 'desktop', error: 'only' });

    const latest = latestFailuresByAlert(db);
    expect(latest.size).toBe(2);
    expect(latest.get(first)?.error).toBe('newer');
    expect(latest.get(second)?.channel).toBe('desktop');
  });

  describe('retry queue', () => {
    it('schedules the first retry one minute after a failure', () => {
      db = open();
      const alertId = seedAlert(db);
      recordDeliveryFailure(
        db,
        { alertId, channel: 'email', error: 'smtp down' },
        { at: '2026-01-01T00:00:00.000000+00:00' },
      );

      const [row] = listDeliveryRetries(db);
      expect(row).toMatchObject({
        alertId,
        channel: 'email',
        attempts: 1,
        nextAttemptAt: '2026-01-01T00:01:00.000000+00:00',
        lastError: 'smtp down',
        dead: false,
      });
    });

    it('backs off exponentially and eventually marks the retry dead', () => {
      db = open();
      const alertId = seedAlert(db);
      let at = new Date('2026-01-01T00:00:00.000Z');
      let row = scheduleDeliveryRetry(
        db,
        { alertId, channel: 'email', error: 'first' },
        { at },
      );
      expect(row.attempts).toBe(1);
      expect(row.nextAttemptAt).toBe('2026-01-01T00:01:00.000000+00:00');

      at = new Date('2026-01-01T00:01:00.000Z');
      row = scheduleDeliveryRetry(
        db,
        { alertId, channel: 'email', error: 'second' },
        { at },
      );
      expect(row.attempts).toBe(2);
      expect(row.nextAttemptAt).toBe('2026-01-01T00:03:00.000000+00:00');

      for (let attempt = 3; attempt <= 8; attempt += 1) {
        at = new Date(`2026-01-01T0${attempt}:00:00.000Z`);
        row = scheduleDeliveryRetry(
          db,
          { alertId, channel: 'email', error: `attempt ${attempt}` },
          { at },
        );
      }
      expect(row.attempts).toBe(8);
      expect(row.dead).toBe(true);
      expect(listDeliveryRetries(db)).toEqual([]);
      expect(listDeliveryRetries(db, { includeDead: true })).toHaveLength(1);
    });

    it('filters due rows and clears a successful channel', () => {
      db = open();
      const alertId = seedAlert(db);
      scheduleDeliveryRetry(
        db,
        { alertId, channel: 'email', error: 'smtp down' },
        { at: '2026-01-01T00:00:00.000Z' },
      );
      expect(
        listDeliveryRetries(db, { due: true, now: '2026-01-01T00:00:30.000Z' }),
      ).toEqual([]);
      expect(
        listDeliveryRetries(db, { due: true, now: '2026-01-01T00:01:00.000Z' }),
      ).toHaveLength(1);

      expect(clearDeliveryRetry(db, alertId, 'email')).toBe(1);
      expect(listDeliveryRetries(db, { includeDead: true })).toEqual([]);
    });

    it('prunes old retry rows', () => {
      db = open();
      const alertId = seedAlert(db);
      const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
      const fresh = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000);
      scheduleDeliveryRetry(db, { alertId, channel: 'email', error: 'old' }, { at: old });
      scheduleDeliveryRetry(db, { alertId, channel: 'webhook', error: 'new' }, { at: fresh });

      expect(pruneDeliveryRetries(db, 30)).toBe(1);
      expect(listDeliveryRetries(db, { includeDead: true }).map((row) => row.channel)).toEqual([
        'webhook',
      ]);
    });
  });

  it('rejects an invalid alert id and a blank channel', () => {
    db = open();
    expect(() => recordDeliveryFailure(db as never, { alertId: 0, channel: 'email', error: 'x' })).toThrow(
      /alertId/,
    );
    expect(() =>
      recordDeliveryFailure(db as never, { alertId: 1, channel: '   ', error: 'x' }),
    ).toThrow(/channel/);
  });
});
