import { describe, expect, it } from 'vitest';
import { LiveWindow, parseFrame, visibleSample } from '../../src/runtime/telemetry';

const gpu = { uuid: 'abc', name: 'A100', index: 0, util: 0, temperature: 45, used_mb: 1, total_mb: 81920 };
const frame = { cpu: 10, memory: 23, gpus: [gpu], source: 'nvml', interval_ms: 1000, sampled_at: 1, jobs: [
  { uuid: 'abc', user: 'lee', pid: 1, used_mb: 1 }, { uuid: 'abc', user: 'other', pid: 2, used_mb: 0 },
] };

describe('live telemetry', () => {
  it('does not remove jobs from an already published frame while compacting the window', () => {
    const window = new LiveWindow();
    const published = window.append('lab', parseFrame(JSON.stringify(frame)), 100);
    window.append('lab', parseFrame(JSON.stringify({ ...frame, jobs: [] })), 1100);
    expect(window.history('lab', 1100)[0].jobs).toBeUndefined();
    expect(published.jobs).toHaveLength(2);
  });

  it('keeps the last successful job observation across failures until a confirmed empty result', () => {
    const window = new LiveWindow();
    const push = (at: number, changes: object) => window.append('lab', parseFrame(JSON.stringify({
      ...frame, jobs: undefined, sampled_at: at, ...changes,
    })), at);
    push(1000, { jobs: frame.jobs });
    const failed = push(11000, { jobs_quality: 'error', jobs: [] });
    expect(failed).toMatchObject({ jobs_quality: 'error', jobs_sampled_at: 1000, jobs: frame.jobs });
    const next = push(12000, {});
    expect(next.jobs_quality).toBe('error');
    expect(visibleSample(next, new Map([['lab', new Set(['third'])]]))).toMatchObject({ jobs: [] });
    expect(push(21000, { jobs: [] })).toMatchObject({ jobs: [], jobs_quality: 'ok', jobs_sampled_at: 21000 });
    expect(push(52000, {})).toMatchObject({ jobs_quality: 'stale' });
    expect(push(53000, { jobs_quality: 'unsupported' }).jobs_quality).toBe('unsupported');
  });

  it('validates optional GPU metrics, tracks activity without disclosing owners and separates job peaks', () => {
    const window = new LiveWindow();
    const point = window.append('lab', parseFrame(JSON.stringify({ ...frame, gpus: [{ ...gpu,
      power_w: 70.5, power_limit_w: 250, clock_mhz: 1260, bandwidth_pct: 101, ecc_uncorrected: 0,
      throttle_mask: 8, pcie_gen: 4, pcie_width: 16 }], jobs: [{ ...frame.jobs[0], runtime_s: 42 }],
    })), 100);
    const member = visibleSample(point, new Map([['lab', new Set(['other'])]]));
    expect(member?.gpus[0]).toMatchObject({ power_w: 70.5, power_limit_w: 250, clock_mhz: 1260,
      bandwidth_pct: null, ecc_uncorrected: 0, throttle_mask: 8, pcie_gen: 4, pcie_width: 16, busy: true });
    expect(member?.jobs).toEqual([]);
    expect(point.jobs?.[0]).toMatchObject({ runtime_s: 42, peak_mb: 1 });
    const next = window.append('lab', parseFrame(JSON.stringify({ ...frame, jobs: [{ ...frame.jobs[0], used_mb: 0, runtime_s: 52 }] })), 10100);
    expect(next.jobs?.[0].peak_mb).toBe(1);
  });
  it('keeps the last 600 points, expires by age even without writes, and stores jobs only on the latest sample', () => {
    const window = new LiveWindow();
    for (let index = 0; index < 620; index++) window.append('lab', parseFrame(JSON.stringify(frame)), index * 500);
    const data = window.history('lab', 310000);
    expect(data).toHaveLength(600);
    expect(data[0].seq).toBe(21);
    expect(data[598].jobs).toBeUndefined();
    expect(data[599].jobs).toHaveLength(2);
    expect(window.history('lab', 909500)).toEqual([]);
    expect(window.latest(909500)).toEqual([]);
  });

  it('filters jobs before transmission, and forgets detached hosts', () => {
    const window = new LiveWindow();
    const point = window.append('lab', parseFrame(JSON.stringify(frame)), 100);
    expect(visibleSample(point, new Map())).toBeNull();
    const member = visibleSample(point, new Map([['lab', new Set(['lee'])]]));
    expect(member?.jobs?.map(job => job.user)).toEqual(['lee']);
    expect(point.jobs).toHaveLength(2);
    window.remove('lab');
    expect(window.latest(101)).toHaveLength(0);
  });

  it('retains devices with missing measurements and never treats them as idle', () => {
    expect(parseFrame(JSON.stringify({ ...frame, gpus: [{ ...gpu, util: 'N/A' }] }))).toMatchObject({quality:'partial',gpus:[{util:null}]});
    expect(() => parseFrame('not JSON')).toThrow();
    expect(() => parseFrame('{}')).toThrow();
  });
});
