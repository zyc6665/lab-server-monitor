import { describe, expect, it } from 'vitest';
import { isFresh, mergeSamples, type LiveSample } from '../src/renderer/telemetry';

const sample: LiveSample = { host:'node', seq:3, stream:'one', received_at:10000, sampled_at:10000, interval_ms:1000,
  cpu:2, memory:4, quality:'ok', source:'nvml', gpus:[] };

describe('live samples', () => {
  it('drops job history and replaces same-sequence jobs with the filtered snapshot', () => {
    const withJob = { ...sample, jobs: [{ user: 'student', pid: 22, uuid: 'card', used_mb: 10 }] };
    const first = mergeSamples({}, [withJob]);
    expect(mergeSamples(first, [sample]).node[0].jobs).toBeUndefined();
    const next = mergeSamples(first, [{ ...withJob, seq: 4 }]);
    expect(next.node[0].jobs).toBeUndefined();
    expect(next.node[1].jobs).toHaveLength(1);
  });

  it('merges an older history response with newer events and rejects duplicates', () => {
    const events = mergeSamples({}, [sample]);
    const data = mergeSamples(events, [{ ...sample, seq:2, received_at:9000 }, sample]);
    expect(data.node.map(point => point.seq)).toEqual([2,3]);
    expect(mergeSamples(data,[{...sample,stream:'two',seq:1,received_at:11000}]).node).toHaveLength(1);
    expect(mergeSamples(data,[{...sample,seq:4,received_at:611000}]).node).toHaveLength(1);
  });

  it('marks missing, errored and delayed streams stale independently of HTTP', () => {
    expect(isFresh(sample,12000)).toBe(true);
    expect(isFresh(sample,13001)).toBe(false);
    expect(isFresh({...sample, quality:'error'},10001)).toBe(false);
    expect(isFresh(undefined,12000)).toBe(false);
  });
});
