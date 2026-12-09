import { describe, expect, it } from 'vitest';

import { evaluateCapacityAlerts } from '../../src/alerts/rules';

function forecast(overrides: Record<string, unknown> = {}) {
  return {
    key: 'disk',
    label: '磁盘',
    current: 82,
    days_to_threshold: 30,
    status: 'warning',
    threshold: 90,
    ...overrides,
  } as never;
}

describe('evaluateCapacityAlerts', () => {
  it('fires when the threshold is reached within the horizon', () => {
    const events = evaluateCapacityAlerts('gpu-01', [forecast({ days_to_threshold: 7 })], {
      days: 7,
    });
    expect(events).toHaveLength(1);
    expect(events[0].category).toBe('capacity');
    expect(events[0].severity).toBe('warning');
    expect(events[0].fingerprint).toBe('capacity:gpu-01:disk');
  });

  it('ignores stable metrics and forecasts past the horizon', () => {
    expect(
      evaluateCapacityAlerts('h', [
        forecast({ status: 'stable', days_to_threshold: 1 }),
        forecast({ days_to_threshold: 30 }),
      ], { days: 7 }),
    ).toEqual([]);
  });

  it('always fires critical forecasts and supports multiple metrics', () => {
    const events = evaluateCapacityAlerts('h', [
      forecast({ status: 'critical', days_to_threshold: 0 }),
      forecast({ key: 'memory', label: '内存', days_to_threshold: 3 }),
    ]);
    expect(events.map((event) => event.fingerprint)).toEqual([
      'capacity:h:disk',
      'capacity:h:memory',
    ]);
  });
});
