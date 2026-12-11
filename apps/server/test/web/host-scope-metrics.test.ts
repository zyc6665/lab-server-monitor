import { describe, expect, it } from 'vitest';

import { filterMetricsForAccounts } from '../../src/web/host-scope';

describe('filterMetricsForAccounts', () => {
  it('keeps aggregate metrics and removes other users from row lists', () => {
    const metrics = {
      cpuUsagePercent: 42,
      loggedInUsers: [
        { username: 'zhangsan', terminal: 'pts/0' },
        { username: 'otheruser', terminal: 'pts/1' },
      ],
      processCountsByUser: [
        { username: 'zhangsan', count: 3 },
        { username: 'otheruser', count: 9 },
      ],
      topCpuProcesses: [
        { username: 'zhangsan', pid: 1, command: 'python train.py' },
        { username: 'otheruser', pid: 2, command: 'matlab' },
      ],
      topMemoryProcesses: [
        { username: 'otheruser', pid: 2, command: 'matlab' },
      ],
      gpuProcesses: [
        { username: 'zhangsan', pid: 3, command: 'python train.py' },
        { username: null, pid: 4, command: 'nvidia-smi' },
      ],
    };

    const filtered = filterMetricsForAccounts(metrics, new Set(['zhangsan'])) as typeof metrics;
    expect(filtered.cpuUsagePercent).toBe(42);
    expect(filtered.loggedInUsers).toEqual([{ username: 'zhangsan', terminal: 'pts/0' }]);
    expect(filtered.processCountsByUser).toEqual([{ username: 'zhangsan', count: 3 }]);
    expect(filtered.topCpuProcesses).toEqual([
      { username: 'zhangsan', pid: 1, command: 'python train.py' },
    ]);
    expect(filtered.topMemoryProcesses).toEqual([]);
    expect(filtered.gpuProcesses).toEqual([
      { username: 'zhangsan', pid: 3, command: 'python train.py' },
    ]);
  });

  it('leaves non-object metric payloads untouched', () => {
    expect(filterMetricsForAccounts(null, new Set())).toBeNull();
    expect(filterMetricsForAccounts(undefined, new Set())).toBeUndefined();
    expect(filterMetricsForAccounts('x', new Set())).toBe('x');
  });
});
