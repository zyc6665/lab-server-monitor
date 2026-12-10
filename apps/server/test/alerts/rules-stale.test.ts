import { describe, expect, it } from 'vitest';

import {
  evaluateOfflineAlerts,
  evaluateStaleAlerts,
  fingerprintFor,
} from '../../src/alerts/rules';

const NOW = new Date('2026-12-09T12:00:00.000Z');

describe('evaluateStaleAlerts', () => {
  it('does not alert while the last success is within the threshold', () => {
    expect(
      evaluateStaleAlerts('gpu-01', '2026-12-09T11:41:00.000Z', {
        now: NOW,
        intervalSeconds: 600,
      }),
    ).toEqual([]);
  });

  it('does not alert exactly at the threshold boundary', () => {
    expect(
      evaluateStaleAlerts('gpu-01', '2026-12-09T11:40:00.000Z', {
        now: NOW,
        intervalSeconds: 600,
      }),
    ).toEqual([]);
  });

  it('alerts one millisecond past the threshold with an exact fingerprint', () => {
    const events = evaluateStaleAlerts('gpu-01', '2026-12-09T11:39:59.999Z', {
      now: NOW,
      intervalSeconds: 600,
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      host_name: 'gpu-01',
      category: 'stale',
      severity: 'warning',
      title: '数据已陈旧',
      fingerprint: fingerprintFor('stale', 'gpu-01'),
    });
    expect(events[0].message).toContain('2026-12-09T11:39:59.999Z');
    expect(events[0].message).toContain('1200');
  });

  it('honours a custom multiplier', () => {
    const events = evaluateStaleAlerts('gpu-01', '2026-12-09T11:49:59.000Z', {
      now: NOW,
      intervalSeconds: 600,
      multiplier: 1,
    });
    expect(events).toHaveLength(1);
  });

  it('ignores hosts that have never succeeded or have an invalid timestamp', () => {
    expect(
      evaluateStaleAlerts('gpu-01', null, { now: NOW, intervalSeconds: 600 }),
    ).toEqual([]);
    expect(
      evaluateStaleAlerts('gpu-01', 'not-a-date', {
        now: NOW,
        intervalSeconds: 600,
      }),
    ).toEqual([]);
  });
});

describe('evaluateOfflineAlerts', () => {
  it('does not alert below the threshold', () => {
    expect(evaluateOfflineAlerts('gpu-01', 1, 2)).toEqual([]);
  });

  it('alerts at the threshold with the offline fingerprint', () => {
    const events = evaluateOfflineAlerts('gpu-01', 2, 2);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      category: 'offline',
      severity: 'critical',
      fingerprint: fingerprintFor('offline', 'gpu-01'),
    });
    expect(events[0].message).toContain('连续 2 次');
  });

  it('does not alert when the threshold is disabled', () => {
    expect(evaluateOfflineAlerts('gpu-01', 10, 0)).toEqual([]);
  });
});
