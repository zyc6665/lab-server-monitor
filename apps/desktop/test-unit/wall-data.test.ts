import { describe, expect, it } from 'vitest';
import type { HostSummaryRow } from '../src/renderer/api-types';
import { averageLoad, matrixRow, matrixTotals, nextNode, nodeState, processSummary, rackPosition, rackSelection } from '../src/renderer/views/wall-data';
import type { LiveJob, LiveSample } from '../src/renderer/telemetry';

function host(name: string, values: Partial<HostSummaryRow> = {}): HostSummaryRow {
  return {
    name, online: true, host: null, group: null, owner: null, tags: null, collected_at: null,
    cpu_percent: null, memory_percent: null, gpu_memory_percent: null, disk_percent: null,
    logged_in_user_count: 0, active_alert_count: 0, ...values,
  };
}

describe('monitor wall', () => {
  it('averages valid online samples including zero, without inventing missing metrics', () => {
    const fleet = [host('a', { online: false, cpu_percent: 99 }), host('b', { cpu_percent: 0 }),
      host('c', { cpu_percent: 40 }), host('d'), host('e', { cpu_percent: NaN })];
    expect(averageLoad(fleet, 'cpu_percent')).toBe(20);
    expect(averageLoad(fleet, 'memory_percent')).toBeNull();
    expect(averageLoad([], 'cpu_percent')).toBeNull();
  });

  it('keeps offline nodes distinct even with active alerts', () => {
    expect(nodeState(host('a', { online: false, active_alert_count: 1 }))).toBe('offline');
    expect(nodeState(host('b', { active_alert_count: 1 }))).toBe('warning');
    expect(nodeState(host('c'))).toBe('online');
  });

  it('locates an alert across pages and keeps the selected name through reordering and removal', () => {
    const hosts = Array.from({ length: 19 }, (_, index) => host(`gpu-${index}`, { active_alert_count: index === 17 ? 1 : 0 }));
    expect(rackSelection(hosts, null).host.name).toBe('gpu-17');
    expect(rackSelection(hosts, 'gpu-18')).toMatchObject({ page: 1, visible: hosts.slice(16) });
    expect(rackSelection([...hosts].reverse(), 'gpu-18').page).toBe(0);
    expect(rackSelection(hosts, 'removed').host.name).toBe('gpu-17');
    expect(rackSelection([], null).host).toBeUndefined();
  });

  it('keeps every cabinet inside the projection for any page size', () => {
    for (let count = 1; count <= 16; count++) {
      const positions = Array.from({ length: count }, (_, index) => rackPosition(index, count));
      expect(new Set(positions.map(point => `${point.left}/${point.top}`)).size).toBe(count);
      expect(positions.every(point => point.left >= 48 && point.left <= 672 && point.top >= 82 && point.top <= 320)).toBe(true);
    }
  });
});

describe('GPU matrix', () => {
  const now = 200000;
  const points = Array.from({ length: 181 }, (_, seq): LiveSample => ({
    host: 'a', seq, stream: 'run', sampled_at: 20000 + seq * 1000, received_at: 20000 + seq * 1000,
    cpu: 30, memory: 22, interval_ms: 1000, quality: 'ok', source: 'nvml', jobs_quality: 'ok', jobs: [],
    gpus: [0,1].map(index => ({ index, uuid: 'card-' + index, name: 'H100', temperature: 35, util: index ? 65 : 0,
      used_mb: index ? 7000 : 0, total_mb: index ? 10000 : 40000, busy: !!index })),
  }));
  const snapshot = { name: 'a', cards: 2, tflops: 1512 };
  const slot = { id: 4, host: 'a', uuid: 'card-0', gpu_index: 0, status: 'confirmed' as const, ahead: 0,
    starts_at: now, ends_at: now + 1000 };
  it('weighs VRAM by capacity, keeps zero readings, and requires three minutes before counting idle', () => {
    const row = matrixRow(host('a'), points, snapshot, now, []);
    expect(matrixTotals([row])).toMatchObject({ valid: 2, total: 2, idle: 1, memory: 14 });
    expect(matrixTotals([matrixRow(host('a'), points.slice(1), snapshot, now, [])]).idle).toBe(0);
  });
  it('excludes maintenance and current reservations by host and UUID, but not queued or expired slots', () => {
    expect(matrixRow(host('a'), points, snapshot, now, [slot]).cards[0].allocation).toBe('已预约');
    expect(matrixTotals([matrixRow(host('a'), points, snapshot, now, [slot])]).idle).toBe(0);
    expect(matrixTotals([matrixRow(host('a', { silenced: true }), points, snapshot, now, [])]).idle).toBe(0);
    expect(matrixTotals([matrixRow(host('a'), points, snapshot, now, [
      { ...slot, status: 'queued' }, { ...slot, host: 'b' }, { ...slot, uuid: 'other' },
      { ...slot, starts_at: now - 1000, ends_at: now },
    ])]).idle).toBe(1);
    expect(matrixTotals([matrixRow(host('a'), points, snapshot, now, undefined)]).idle).toBeNull();
  });
  it('preserves expected slots and excludes missing, expired and failing readings from totals', () => {
    const last = points.at(-1)!;
    const partial = matrixRow(host('a'), [{...last, gpus: last.gpus.slice(1)}], snapshot, now, []);
    expect(partial.cards).toHaveLength(2);
    expect(matrixTotals([partial])).toMatchObject({ valid: 1, total: 2, memory: 70 });
    for (const row of [matrixRow(host('a'), points, snapshot, now + 3001, []),
      matrixRow(host('a'), [...points, { ...last, quality: 'error', gpus: [] }], snapshot, now, [])]) {
      expect(row.cards[1].card.util).toBe(65);
      expect(matrixTotals([row])).toMatchObject({ valid: 0, total: 2, memory: null, idle: null });
      expect(row.cards[1].jobs).toBeNull();
    }
  });
  it('never treats failed job queries as zero jobs or free cards', () => {
    const row = matrixRow(host('a'), [...points.slice(0,-1), {...points.at(-1)!, jobs_quality:'error'}], snapshot, now, []);
    expect(row.cards[0].jobs).toBeNull();
    expect(matrixTotals([row]).idle).toBeNull();
  });
  it('rotates across the full inventory and tolerates a disappeared selection', () => {
    const nodes = [host('a'),host('b'),host('c')];
    expect(nextNode(nodes, 'b')).toBe('c');
    expect(nextNode(nodes, 'c')).toBe('a');
    expect(nextNode(nodes, 'removed')).toBe('a');
    expect(nextNode([], 'removed')).toBeNull();
  });

  it('keeps idle honest with jobs_total even when the visible process list is filtered', () => {
    const last = points.at(-1)!;
    const filtered = [...points.slice(0, -1), {
      ...last, jobs: [], gpus: last.gpus.map((gpu, index) => index === 0 ? { ...gpu, jobs_total: 2 } : gpu),
    }];
    const row = matrixRow(host('a'), filtered, snapshot, now, []);
    expect(row.cards[0].jobs).toBe(2);
    expect(row.cards[0].jobsTotal).toBe(2);
  });
});

describe('process summary', () => {
  const jobs: LiveJob[] = [
    { uuid: 'card-0', pid: 1, user: 'root', used_mb: 1024, owner: { source: 'container', display_name: '李同学' } },
    { uuid: 'card-0', pid: 2, user: 'root', used_mb: 2048, owner: { source: 'container', display_name: '张同学' } },
    { uuid: 'card-0', pid: 3, user: 'root', used_mb: 64, owner: { source: 'unclaimed' } },
  ];

  it('prefers the collector total and hides names by default', () => {
    expect(processSummary(null, 3)).toBe('3 进程');
    expect(processSummary(jobs, 3)).toBe('3 进程');
    expect(processSummary(jobs, null)).toBe('3 进程');
  });

  it('names distinct owners only when allowed and ignores unclaimed rows for the count', () => {
    expect(processSummary(jobs, 3, true)).toBe('李同学 等 2 人 · 3 进程');
    expect(processSummary([jobs[0]], 1, true)).toBe('李同学 · 1 进程');
    expect(processSummary([jobs[2]], 1, true)).toBe('1 进程');
  });

  it('treats zero and unknown counts as no summary', () => {
    expect(processSummary([], 0)).toBeNull();
    expect(processSummary(null, null)).toBeNull();
    expect(processSummary(undefined, undefined)).toBeNull();
  });
});
