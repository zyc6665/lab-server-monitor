import { describe, expect, it } from 'vitest';

import { filterMetricsForAccounts } from '../../src/web/host-scope';

describe('filterMetricsForAccounts', () => {
  it('keeps aggregate metrics and removes other users from row lists', () => {
    const metrics = {
      cpu_usage_percent: 42,
      logged_in_users: [
        { username: 'zhangsan', terminal: 'pts/0' },
        { username: 'otheruser', terminal: 'pts/1' },
      ],
      process_counts_by_user: [
        { username: 'zhangsan', count: 3 },
        { username: 'otheruser', count: 9 },
      ],
      top_cpu_processes: [
        { username: 'zhangsan', pid: 1, command: 'python train.py' },
        { username: 'otheruser', pid: 2, command: 'matlab' },
      ],
      top_memory_processes: [
        { username: 'otheruser', pid: 2, command: 'matlab' },
      ],
      gpu_processes: [
        { username: 'zhangsan', pid: 3, command: 'python train.py' },
        { username: null, pid: 4, command: 'nvidia-smi' },
      ],
    };

    const filtered = filterMetricsForAccounts(metrics, new Set(['zhangsan'])) as typeof metrics;
    expect(filtered.cpu_usage_percent).toBe(42);
    expect(filtered.logged_in_users).toEqual([{ username: 'zhangsan', terminal: 'pts/0' }]);
    expect(filtered.process_counts_by_user).toEqual([{ username: 'zhangsan', count: 3 }]);
    expect(filtered.top_cpu_processes).toEqual([
      { username: 'zhangsan', pid: 1, command: 'python train.py' },
    ]);
    expect(filtered.top_memory_processes).toEqual([]);
    expect(filtered.gpu_processes).toEqual([
      { username: 'zhangsan', pid: 3, command: 'python train.py' },
    ]);
  });

  it('leaves non-object metric payloads untouched', () => {
    expect(filterMetricsForAccounts(null, new Set())).toBeNull();
    expect(filterMetricsForAccounts(undefined, new Set())).toBeUndefined();
    expect(filterMetricsForAccounts('x', new Set())).toBe('x');
  });
});
