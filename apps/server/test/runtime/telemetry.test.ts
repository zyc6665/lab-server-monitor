import { describe, expect, it } from 'vitest';
import { LiveWindow, parseFrame, projectSample, visibleSample, type LiveJobOwner } from '../../src/runtime/telemetry';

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

  it('parses process identity, container facts and builds a stable process key', () => {
    const containerId = 'A'.repeat(64);
    const parsed = parseFrame(JSON.stringify({
      ...frame, instance: 'inst', boot_id: 'boot',
      jobs: [{
        uuid: 'abc', user: 'root', pid: 10, used_mb: 5, start_ticks: 1234,
        process_name: 'python', container_id: containerId, container_name: 'train', container_state: 'docker',
      }],
    }));
    const job = parsed.jobs![0];
    expect(job.process_key).toBe('inst:boot:10:1234');
    expect(job.container_id).toBe('a'.repeat(64));
    expect(job.container_name).toBe('train');
    expect(job.container_state).toBe('docker');
    expect(job.process_name).toBe('python');
  });

  it('detects PID reuse via process key and keeps per-card peaks separate', () => {
    const window = new LiveWindow();
    const push = (pid: number, start: number, uuid: string, used: number, at: number) => window.append(
      'lab', parseFrame(JSON.stringify({
        ...frame, instance: 'inst', boot_id: 'boot', sampled_at: at,
        gpus: [{ ...gpu, uuid }],
        jobs: [{ uuid, user: 'lee', pid, used_mb: used, runtime_s: at / 1000, start_ticks: start }],
      })), at,
    );
    push(10, 100, 'abc', 200, 1000);
    expect(push(10, 100, 'abc', 100, 2000).jobs![0].peak_mb).toBe(200);
    // Same PID, new start clock tick => a different process; peak resets.
    expect(push(10, 900, 'abc', 100, 3000).jobs![0].peak_mb).toBe(100);

    const cross = window.append('lab', parseFrame(JSON.stringify({
      ...frame, instance: 'inst', boot_id: 'boot', sampled_at: 4000,
      gpus: [{ ...gpu, uuid: 'abc' }, { ...gpu, uuid: 'def' }],
      jobs: [
        { uuid: 'abc', user: 'lee', pid: 7, used_mb: 300, start_ticks: 5, runtime_s: 1 },
        { uuid: 'def', user: 'lee', pid: 7, used_mb: 10, start_ticks: 5, runtime_s: 1 },
      ],
    })), 4000);
    expect(cross.jobs).toHaveLength(2);
    expect(cross.jobs!.find(job => job.uuid === 'abc')!.peak_mb).toBe(300);
    expect(cross.jobs!.find(job => job.uuid === 'def')!.peak_mb).toBe(10);
  });

  it('reports full-card process counts and never leaks details to observers', () => {
    const point = new LiveWindow().append('lab', parseFrame(JSON.stringify({
      ...frame, gpus: [{ ...gpu, uuid: 'abc' }],
      jobs: [{
        uuid: 'abc', user: 'lee', pid: 1, used_mb: 1, start_ticks: 1,
        process_name: 'train', container_id: 'a'.repeat(64), container_name: 'c', container_state: 'docker',
      }],
    })), 100);
    expect(point.gpus[0].jobs_total).toBe(1);
    const observer = projectSample(point, { role: 'observer' })!;
    expect(observer.gpus[0].jobs_total).toBe(1);
    expect(observer.jobs).toBeUndefined();
    const admin = projectSample(point, {
      role: 'admin', owner: () => ({ source: 'container', display_name: '李' }),
    })!;
    expect(admin.jobs![0].container_ref).toBe('a'.repeat(12));
    expect(admin.jobs![0].owner).toMatchObject({ source: 'container', display_name: '李' });
    expect((admin.jobs![0] as { container_id?: string }).container_id).toBeUndefined();
  });

  it('trims a personal feed to own jobs and never shows another member', () => {
    const point = new LiveWindow().append('lab', parseFrame(JSON.stringify({
      ...frame, gpus: [{ ...gpu, uuid: 'abc' }],
      jobs: [
        { uuid: 'abc', user: 'lee', pid: 1, used_mb: 1, start_ticks: 1 },
        { uuid: 'abc', user: 'other', pid: 2, used_mb: 1, start_ticks: 2 },
        {
          uuid: 'abc', user: 'root', pid: 3, used_mb: 1, start_ticks: 3,
          container_id: 'b'.repeat(64), container_state: 'docker',
        },
      ],
    })), 100);
    const memberId = 7;
    const own = projectSample(point, {
      role: 'member', accounts: new Map([['lab', new Set(['lee'])]]), memberId,
      owner: (_host, job) => {
        if (job.container_id === 'b'.repeat(64)) {
          return { source: 'container', member_id: memberId, account: 'lee' };
        }
        if (job.user === 'lee') return { source: 'account', member_id: memberId, account: 'lee' };
        return { source: 'unclaimed' };
      },
    })!;
    expect(own.jobs!.map(job => job.pid).sort()).toEqual([1, 3]);
    expect(own.gpus[0].jobs_total).toBe(3);
    expect(projectSample(point, { role: 'member', accounts: new Map(), memberId: 9 })).toBeNull();
  });

  it('never leaks machine identity/internal ids and gates container jobs by binding', () => {
    const memberId = 7;
    const cidOwn = 'a'.repeat(64);
    const cidOther = 'b'.repeat(64);
    const point = new LiveWindow().append('lab', parseFrame(JSON.stringify({
      ...frame, instance: 'secret-inst', boot_id: 'secret-boot',
      gpus: [{ ...gpu, uuid: 'abc' }],
      jobs: [
        { uuid: 'abc', user: 'root', pid: 1, used_mb: 1, start_ticks: 1, container_id: cidOwn, container_state: 'docker' },
        { uuid: 'abc', user: 'lee', pid: 2, used_mb: 1, start_ticks: 2, container_id: cidOther, container_state: 'docker' },
        { uuid: 'abc', user: 'lee', pid: 3, used_mb: 1, start_ticks: 3, container_state: 'host' },
        { uuid: 'abc', user: 'root', pid: 4, used_mb: 1, start_ticks: 4, container_state: 'host' },
        { uuid: 'abc', user: 'lee', pid: 5, used_mb: 1, start_ticks: 5, container_state: 'unresolved' },
      ],
    })), 100);
    const owners: Record<string, LiveJobOwner> = {
      [cidOwn]: { source: 'container', member_id: memberId, account: 'lee' },
      [cidOther]: { source: 'container', member_id: 8, account: 'zhang' },
    };
    const ownerFor = (_host: string, job: { container_id?: string; user: string }): LiveJobOwner => {
      if (job.container_id) return owners[job.container_id];
      if (job.user === 'lee') return { source: 'account', member_id: memberId, account: 'lee' };
      return { source: 'unclaimed' };
    };
    const sample = projectSample(point, {
      role: 'member', accounts: new Map([['lab', new Set(['lee'])]]), memberId,
      owner: ownerFor,
    })!;
    // pid1 = own container; pid3 = native lee; pid2 container belongs to another
    // member despite the same process account; root native and unresolved drop.
    expect(sample.jobs!.map(job => job.pid).sort()).toEqual([1, 3]);
    expect(sample.instance).toBeUndefined();
    expect(sample.boot_id).toBeUndefined();
    expect(JSON.stringify(sample)).not.toContain('secret-inst');
    expect(JSON.stringify(sample)).not.toContain('secret-boot');
    expect(sample.jobs!.some(job => 'container_id' in job)).toBe(false);

    const admin = projectSample(point, { role: 'admin', owner: ownerFor })!;
    expect(admin.jobs![0].container_ref).toBe(cidOwn.slice(0, 12));
    expect(admin.jobs![0].owner).toEqual({ source: 'container', account: 'lee' });
    expect(JSON.stringify(admin)).not.toContain(cidOwn);
  });

  it('does not invent jobs for a job-less stale reading', () => {
    const point = new LiveWindow().append('lab', parseFrame(JSON.stringify({ ...frame, jobs_quality: 'error' })), 100);
    const sample = projectSample(point, {
      role: 'member', accounts: new Map([['lab', new Set(['lee'])]]), memberId: 1,
    })!;
    expect(sample.jobs).toBeUndefined();
    expect(sample.jobs_quality).toBe('error');
  });

  it('masks carried-over stale/errored jobs instead of re-attributing them', () => {
    const window = new LiveWindow();
    const owner = (): LiveJobOwner => ({ source: 'account', member_id: 7, account: 'lee' });
    const memberAccess = {
      role: 'member' as const, accounts: new Map([['lab', new Set(['lee'])]]), memberId: 7, owner,
    };
    const fresh = window.append('lab', parseFrame(JSON.stringify({
      ...frame, instance: 'inst', sampled_at: 1000,
      jobs: [{ uuid: 'abc', user: 'lee', pid: 1, used_mb: 1, start_ticks: 1 }],
    })), 1000);
    expect(projectSample(fresh, memberAccess)!.jobs!.map(job => job.pid)).toEqual([1]);

    // A failed probe carries the last successful jobs forward in the window, but
    // they must not reach a client as if they were current.
    const failed = window.append('lab', parseFrame(JSON.stringify({
      ...frame, instance: 'inst', sampled_at: 2000, jobs_quality: 'error', jobs: [],
    })), 2000);
    expect(failed.jobs!.map(job => job.pid)).toEqual([1]);
    expect(projectSample(failed, memberAccess)!.jobs).toBeUndefined();
    expect(projectSample(failed, { role: 'admin', owner })!.jobs).toBeUndefined();
  });
});
