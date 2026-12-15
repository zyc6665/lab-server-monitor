import { afterEach, describe, expect, it } from 'vitest';

import { runDeliveryRetries } from '../../src/alerts/delivery-retry';
import type { AlertsConfig, NotifierProtocol } from '../../src/alerts/engine';
import { getAlert, insertAlert } from '../../src/storage/alerts';
import {
  listDeliveryRetries,
  scheduleDeliveryRetry,
} from '../../src/storage/alert-delivery';
import { openDatabase } from '../../src/storage/db';
import { initSchema } from '../../src/storage/schema';

let db: ReturnType<typeof openDatabase> | null = null;
const CONFIG: AlertsConfig = { enabled: true, email: true, webhook: true };

afterEach(() => {
  db?.close();
  db = null;
});

function open(): ReturnType<typeof openDatabase> {
  const handle = openDatabase(':memory:');
  initSchema(handle);
  return handle;
}

function seed(handle: ReturnType<typeof openDatabase>): number {
  return insertAlert(handle, {
    host_name: 'gpu-01',
    category: 'cpu',
    severity: 'warning',
    title: 'CPU high',
    message: 'CPU usage above threshold',
    fingerprint: 'cpu:gpu-01',
  });
}

const notifier = (
  accept: (channel: string) => boolean,
  fail?: (channel: string) => string | null,
): NotifierProtocol => ({
  dispatch(_event, _config, hooks) {
    const channel = hooks?.only?.[0] ?? '';
    if (accept(channel)) return [channel];
    const error = fail?.(channel);
    if (error) hooks?.onChannelFailure?.({ channel, error });
    return [];
  },
});

describe('runDeliveryRetries', () => {
  it('retries only the failed channel and clears it on success', async () => {
    db = open();
    const alertId = seed(db);
    scheduleDeliveryRetry(
      db,
      { alertId, channel: 'email', error: 'smtp down' },
      { at: '2026-01-01T00:00:00.000Z' },
    );
    const seen: string[] = [];

    const result = await runDeliveryRetries({
      db,
      config: CONFIG,
      notifier: {
        dispatch(_event, _config, hooks) {
          const channel = hooks?.only?.[0] ?? '';
          seen.push(channel);
          return [channel];
        },
      },
      now: '2026-01-01T00:01:00.000Z',
    });

    expect(seen).toEqual(['email']);
    expect(result).toMatchObject({ due: 1, retried: 1, succeeded: 1, failed: 0, dead: 0 });
    expect(listDeliveryRetries(db, { includeDead: true })).toEqual([]);
    expect(getAlert(db, alertId)).toMatchObject({ notified_channels: 'email', notification_attempts: 1 });
  });

  it('advances the backoff when the channel fails again', async () => {
    db = open();
    const alertId = seed(db);
    scheduleDeliveryRetry(
      db,
      { alertId, channel: 'email', error: 'smtp down' },
      { at: '2026-01-01T00:00:00.000Z' },
    );

    const result = await runDeliveryRetries({
      db,
      config: CONFIG,
      notifier: notifier(
        () => false,
        () => 'still down',
      ),
      now: '2026-01-01T00:01:00.000Z',
    });

    expect(result).toMatchObject({ due: 1, retried: 1, succeeded: 0, failed: 1, dead: 0 });
    const [row] = listDeliveryRetries(db);
    expect(row.attempts).toBe(2);
    expect(row.lastError).toBe('still down');
    expect(row.nextAttemptAt).toBe('2026-01-01T00:03:00.000000+00:00');
  });

  it('treats an unavailable channel as a failed attempt', async () => {
    db = open();
    const alertId = seed(db);
    scheduleDeliveryRetry(
      db,
      { alertId, channel: 'webhook', error: 'timeout' },
      { at: '2026-01-01T00:00:00.000Z' },
    );

    const result = await runDeliveryRetries({
      db,
      config: CONFIG,
      notifier: notifier(() => false),
      now: '2026-01-01T00:01:00.000Z',
    });

    expect(result.failed).toBe(1);
    const [row] = listDeliveryRetries(db);
    expect(row.lastError).toMatch(/did not accept/);
  });

  it('drops retries for alerts that have already resolved', async () => {
    db = open();
    const alertId = insertAlert(db, {
      host_name: 'gpu-01',
      category: 'cpu',
      severity: 'warning',
      title: 'CPU high',
      message: 'CPU usage above threshold',
      fingerprint: 'cpu:gpu-01:resolved',
    });
    db.prepare("UPDATE alerts SET status = 'resolved' WHERE id = ?").run(alertId);
    scheduleDeliveryRetry(
      db,
      { alertId, channel: 'email', error: 'smtp down' },
      { at: '2026-01-01T00:00:00.000Z' },
    );

    const result = await runDeliveryRetries({
      db,
      config: CONFIG,
      notifier: notifier(() => true),
      now: '2026-01-01T00:01:00.000Z',
    });

    expect(result).toMatchObject({ due: 1, retried: 0, succeeded: 1 });
    expect(listDeliveryRetries(db, { includeDead: true })).toEqual([]);
  });

  it('drops retries for alerts that no longer exist', async () => {
    db = open();
    scheduleDeliveryRetry(
      db,
      { alertId: 999, channel: 'email', error: 'gone' },
      { at: '2026-01-01T00:00:00.000Z' },
    );

    const result = await runDeliveryRetries({
      db,
      config: CONFIG,
      notifier: notifier(() => true),
      now: '2026-01-01T00:01:00.000Z',
    });

    expect(result).toMatchObject({ due: 1, retried: 0, succeeded: 1 });
    expect(listDeliveryRetries(db, { includeDead: true })).toEqual([]);
  });
});
