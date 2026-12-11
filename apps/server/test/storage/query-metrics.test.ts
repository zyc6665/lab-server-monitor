import { describe, expect, it } from 'vitest';

import {
  getQueryMetrics,
  recordQueryMetric,
  resetQueryMetrics,
} from '../../src/storage/query-metrics';

describe('query metrics', () => {
  it('aggregates counts, slow queries and latency bounds', () => {
    const db = {};
    recordQueryMetric(db, 'user_usage_deltas', 12.34);
    recordQueryMetric(db, 'user_usage_deltas', 250.06);
    recordQueryMetric(db, 'user_usage_series', 5);

    expect(getQueryMetrics(db)).toEqual([
      {
        query: 'user_usage_deltas',
        count: 2,
        slow_count: 1,
        total_ms: 262.4,
        max_ms: 250.1,
        last_ms: 250.1,
      },
      {
        query: 'user_usage_series',
        count: 1,
        slow_count: 0,
        total_ms: 5,
        max_ms: 5,
        last_ms: 5,
      },
    ]);
  });

  it('ignores invalid durations and can be reset', () => {
    const db = {};
    recordQueryMetric(db, 'user_usage_deltas', Number.NaN);
    recordQueryMetric(db, 'user_usage_deltas', -1);
    expect(getQueryMetrics(db)).toEqual([]);
    recordQueryMetric(db, 'user_usage_deltas', 1);
    resetQueryMetrics(db);
    expect(getQueryMetrics(db)).toEqual([]);
  });
});
