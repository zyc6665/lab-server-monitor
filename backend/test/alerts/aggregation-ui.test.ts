import { afterEach, describe, expect, it } from 'vitest';

import { AlertEngine, type NotifierProtocol } from '../../src/alerts/engine';
import type { AlertEvent } from '../../src/alerts/rules';
import { cleanupStorageTests, freshDb } from '../storage-helpers';

afterEach(cleanupStorageTests);

function event(key: string): AlertEvent {
  return {
    host_name: 'gpu-01',
    category: 'system',
    severity: 'warning',
    title: key,
    message: key,
    fingerprint: `system:gpu-01:${key}`,
    reasons: [],
  };
}

function notifier() {
  const calls = { single: 0, batch: 0 };
  const value: NotifierProtocol & { calls: typeof calls } = {
    calls,
    dispatch() {
      calls.single += 1;
      return ['desktop'];
    },
    dispatchBatch() {
      calls.batch += 1;
      return ['desktop'];
    },
  };
  return value;
}

describe('same-host aggregation', () => {
  it('merges three same-host events into one batch delivery', async () => {
    const { db } = freshDb();
    const n = notifier();
    const engine = new AlertEngine({
      db,
      config: { enabled: true, aggregate_by_host: true, consecutive_periods: 1 },
      notifier: n,
    });
    await engine.process([event('cpu'), event('memory'), event('disk')]);
    expect(n.calls.batch).toBe(1);
    expect(n.calls.single).toBe(0);
  });

  it('delivers individually when aggregation is off', async () => {
    const { db } = freshDb();
    const n = notifier();
    const engine = new AlertEngine({
      db,
      config: { enabled: true, aggregate_by_host: false, consecutive_periods: 1 },
      notifier: n,
    });
    await engine.process([event('cpu'), event('memory'), event('disk')]);
    expect(n.calls.batch).toBe(0);
    expect(n.calls.single).toBe(3);
  });
});
