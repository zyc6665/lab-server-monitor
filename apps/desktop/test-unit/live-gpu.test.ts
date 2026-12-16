import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as telemetry from '../src/renderer/telemetry';
import * as polling from '../src/renderer/usePoll';
import type { LiveSample, LiveGpu } from '../src/renderer/telemetry';
import { LiveGpuPanel } from '../src/renderer/views/LiveGpuPanel';
import { GpuProcessPanel, basisLabel, containerLabel, ownerLabel, processView, runtimeLabel } from '../src/renderer/views/GpuProcessPanel';
import { MonitorWall } from '../src/renderer/views/MonitorWall';
import { GpuMatrix } from '../src/renderer/views/GpuMatrix';
import type { HostSummaryRow } from '../src/renderer/api-types';
import { MemberHome } from '../src/renderer/views/MemberHome';
import { gb } from '../src/renderer/views/ComputeView';
import {
  displayCards, freeMemory, liveFrame, matchingCards, memoryPercent, timeTrace, type GpuSnapshot,
} from '../src/renderer/views/live-data';

const first: LiveGpu = { uuid: 'card-a', index: 0, name: 'A100', util: 0, temperature: 42, used_mb: 37 * 1024, total_mb: 80 * 1024 };
const second: LiveGpu = { ...first, uuid: 'card-b', index: 1, util: 98, used_mb: 72 * 1024 };
const snapshot: GpuSnapshot = {
  name: 'gpu-lab', cards: 2, tflops: 624, inventory_at: '2026-12-15T00:00:00Z', valid_cards: 1, quality: 'partial',
  gpus: [first, second].map(gpu => ({ index: gpu.index, name: gpu.name, utilization_percent: gpu.index ? null : 0,
    memory_total_mb: gpu.total_mb, memory_used_mb: gpu.used_mb, temperature_c: gpu.temperature })),
};

function sample(seq: number, changes: Partial<LiveSample> = {}): LiveSample {
  const timestamp = 100_000 + seq * 1000;
  return {
    host: 'gpu-lab', seq, stream: 'first', sampled_at: timestamp, received_at: timestamp,
    interval_ms: 1000, cpu: 20, memory: 35, quality: 'ok', source: 'nvml', gpus: [first, second],
    jobs: [{ uuid: first.uuid, pid: 1234, user: 'alice', used_mb: 2048 }], ...changes,
  };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('real-time GPU readings', () => {
  it('keeps reservation and job identities out of the matrix, including titles and accessible labels', () => {
    const html = renderToStaticMarkup(createElement(GpuMatrix, {
      hosts: [{ name: 'gpu-lab', online: true } as HostSummaryRow], active: 'gpu-lab', device: first.uuid,
      snapshots: new Map([['gpu-lab', snapshot]]), series: { 'gpu-lab': [sample(1)] }, now: 101000,
      bookings: [{ id: 11, host: 'gpu-lab', gpu_index: 0, uuid: first.uuid, status: 'confirmed',
        starts_at: 100000, ends_at: 105000, ahead: 0, display_name: 'private-owner' }],
      ranges: null, onPick: vi.fn(), onOpen: vi.fn(),
    }));
    expect(html).toContain('已预约');
    expect(html).toContain('进程 1');
    expect(html).not.toMatch(/alice|private-owner|card-a|card-b/);
  });
  it('keeps hardware warnings visible on a reserved card and separates booking status from process failures', () => {
    const html = renderToStaticMarkup(createElement(GpuMatrix, {
      hosts: [{ name: 'gpu-lab', online: true } as HostSummaryRow], active: 'gpu-lab', device: second.uuid,
      snapshots: new Map([['gpu-lab', snapshot]]), series: { 'gpu-lab': [sample(1, {
        gpus: [{ ...first, temperature: 91 },second], jobs_quality: 'error',
      })] }, now: 101000, bookings: [{ id: 22, host: 'gpu-lab', gpu_index: 0, uuid: first.uuid,
        status: 'confirmed', starts_at: 100000, ends_at: 105000, ahead: 0 }],
      ranges: null, onPick: vi.fn(), onOpen: vi.fn(),
    }));
    const visible = html.replace(/<[^>]+>/g, ' ');
    expect(visible).toContain('硬件风险');
    expect(visible).toContain('当前无');
    expect(visible).toContain('作业查询失败');
  });
  it('summarizes each node on the wall and never displays expired GPU readings as current', () => {
    vi.spyOn(telemetry, 'useTelemetry').mockReturnValue({ series: {
      'gpu-lab': [sample(10)],
      'short': [sample(10, { host: 'short', gpus: [first] })],
      'stale': [sample(1, { host: 'stale', cpu: 87 })],
    }, now: 110000 });
    const hosts = ['gpu-lab', 'short', 'stale'].map(name => ({ name, online: true } as HostSummaryRow));
    const html = renderToStaticMarkup(createElement(MonitorWall, {
      hosts, operations: null, compute: { hosts: hosts.map(({ name }) => ({ ...snapshot, name })), idle_hosts: [] },
      feedState: 'open', failures: [], onNavigate: vi.fn(), onOpenHost: vi.fn(), onRetry: vi.fn(),
    }));
    expect(html).toContain('gpu-lab · 实时 · 有效 2/2 · CPU 20.0% · GPU 49.0% · 显存 68.1%');
    expect(html).toContain('short · 部分缺测 · 有效 1/2');
    expect(html).toContain('stale · 采样过期 · 有效 0/2 · CPU — · GPU — · 显存 —');
  });

  it('labels failed observations and hides owners and identifiers for public displays', () => {
    const point = sample(1, { jobs_quality: 'error', jobs_sampled_at: 98000, gpus: [{ ...first, power_w: 76, clock_mhz: 1215 }] });
    const render = (privacy: boolean) => renderToStaticMarkup(createElement(LiveGpuPanel, {
      name: 'lab', points: [point], now: 101000, privacy,
    }));
    expect(render(false)).toContain('查询失败');
    expect(render(false)).toContain('76 W');
    expect(render(false)).toContain('1215 MHz');
    expect(render(true)).not.toMatch(/alice|1234|card-a/);
  });
  it('keeps missing, zero, and occupied memory distinct', () => {
    expect(gb(null)).toBe('—');
    expect(freeMemory(first)).toBe(43 * 1024);
    expect(freeMemory({ used_mb: null, total_mb: 1 })).toBeNull();
    expect(freeMemory({ used_mb: 2, total_mb: 1 })).toBeNull();
    expect(memoryPercent([first, second])).toBeCloseTo(68.125);
    expect(memoryPercent([{ ...first, used_mb: null }, second])).toBeNull();
    expect(matchingCards([sample(1)], 101_000, 43)).toEqual([first]);
    expect(matchingCards([sample(1)], 101_000, 44)).toEqual([]);
  });

  it('excludes stale and missing cards from the memory filter without dropping healthy peers', () => {
    const point = sample(1, { quality: 'partial', gpus: [{ ...first, util: null }, second] });
    expect(matchingCards([point], 101_000, 8)).toEqual([second]);
    expect(matchingCards([point], 104_001, 0)).toEqual([]);
    const slower = sample(2, { interval_ms: 5000, source: 'nvidia-smi' });
    expect(liveFrame([slower], 115_000)).toMatchObject({ fresh: true, status: '降频' });
    expect(liveFrame([slower], 117_001)).toMatchObject({ fresh: false, status: '采样过期' });
  });

  it('retains hardware but never substitutes slow utilization or stale memory for a missing card', () => {
    const partial = sample(2, { quality: 'partial', gpus: [second] });
    const outage = sample(3, { quality: 'error', gpus: [] });
    for (const points of [[partial], [sample(1), partial], [sample(1), partial, outage]]) {
      const cards = displayCards(points, snapshot);
      expect(cards).toHaveLength(2);
      expect(cards[0]).toMatchObject({ index: 0, missing: true, used_mb: null, util: null, total_mb: first.total_mb });
      expect(cards[1]).toEqual(second);
    }
    expect(displayCards([], snapshot)[0]).toMatchObject({ used_mb: first.used_mb, util: 0 });
  });

  it('uses real time, breaks on dropped sequences and nulls, and never interpolates across a restart', () => {
    const points = [sample(1), sample(2), sample(4), sample(5, { cpu: null }), sample(6), sample(7, { stream: 'new' })];
    const chart = timeTrace(points, point => point.cpu);
    expect(chart.path).toBe('M0 80L100 80M300 80M500 80M600 80');
    expect(chart.area.match(/Z/g)).toHaveLength(4);
    expect(timeTrace([sample(1), sample(2, { sampled_at: 105_000 })], point => point.cpu).path).not.toContain('L');
  });

  it('retains last good values during sampling errors and labels them historical', () => {
    const points = [sample(1), sample(2, { quality: 'error', gpus: [] })];
    const html = renderToStaticMarkup(createElement(LiveGpuPanel, { snapshot, name: 'gpu-lab', points, now: 102_000 }));
    expect(html).toContain('采样失败');
    expect(html).toContain('已保留历史读数');
    expect(html).toContain('43 GiB');
    expect(html).toContain('98.0%');
    expect(html).toContain('实时有效 0 张');
    expect(matchingCards(points, 102_000, 0)).toEqual([]);
  });

  it('renders both live GPU traces and ownership, with a labelled snapshot-only fallback', () => {
    const render = (points: LiveSample[]) => renderToStaticMarkup(createElement(LiveGpuPanel,
      { snapshot, name: 'gpu-lab', points, now: 102_000 }));
    const html = render([sample(1), sample(2)]);
    expect(html.match(/class="gpu-trace"/g)).toHaveLength(2);
    expect(html).toContain('alice');
    expect(html).toContain('0.0%');
    expect(html).toContain('98.0%');
    const slow = render([]);
    expect(slow).not.toContain('gpu-trace');
    expect(slow).toContain('巡检快照');
    expect(slow).toContain('巡检有效 1 张');
    expect(slow).toContain('部分缺测');
  });

  it('requests self scope, renders personal processes and only the member’s listed hosts', () => {
    const live = vi.spyOn(telemetry, 'useTelemetry').mockReturnValue({
      series: { 'gpu-lab': [sample(1)], 'unbound': [sample(1, { host: 'unbound' })] }, now: 101_000,
    });
    vi.spyOn(polling, 'usePolled').mockReturnValue({ data: { member: 'alice', hosts: [
      { name: 'gpu-lab', account: { state: 'present', issues: [] } },
    ] }, loading: false, error: null, reload: vi.fn() });
    const gpuHtml = renderToStaticMarkup(createElement(MemberHome, {
      identity: { username: 'alice' }, initialTab: 'gpu',
    }));
    expect(live).toHaveBeenCalledWith('self');
    expect(gpuHtml).toContain('PID 1234');
    expect(gpuHtml).toContain('我的显存 2 GiB');
    expect(gpuHtml).not.toContain('unbound');
    const bookingHtml = renderToStaticMarkup(createElement(MemberHome, {
      identity: { username: 'alice' }, initialTab: 'booking',
    }));
    expect(bookingHtml).toContain('剩余 43 GiB');
    expect(bookingHtml).not.toContain('unbound');
  });

  it('renders owned, host and unclaimed processes with container facts and durations', () => {
    const jobs = [
      { uuid: first.uuid, pid: 101, user: 'root', used_mb: 20 * 1024, peak_mb: 24 * 1024, runtime_s: 11520,
        process_name: 'python', container_state: 'docker' as const, container_ref: 'aaaaaaaaaaaa',
        container_name: 'vision-train', owner: { source: 'container' as const, display_name: '李同学' } },
      { uuid: first.uuid, pid: 102, user: 'zhang', used_mb: 8 * 1024, runtime_s: 1440,
        container_state: 'host' as const, owner: { source: 'account' as const, display_name: '张同学' } },
      { uuid: first.uuid, pid: 103, user: 'root', used_mb: 3 * 1024, runtime_s: 360,
        container_state: 'docker' as const, container_ref: 'bbbbbbbbbbbb', container_name: 'exp-02',
        owner: { source: 'unclaimed' as const } },
    ];
    const point = sample(1, { jobs });
    const view = processView([point], 101_000, first.uuid);
    expect(view.jobs).toHaveLength(3);
    expect(view.total).toBe(3);
    expect(containerLabel(jobs[1])).toBe('宿主机');
    expect(containerLabel(jobs[0])).toBe('vision-train');
    expect(basisLabel(jobs[2])).toBe('容器未绑定');
    expect(ownerLabel(jobs[2])).toBe('待认领');
    expect(runtimeLabel(11520)).toBe('3 小时 12 分');

    const onInspect = vi.fn();
    const html = renderToStaticMarkup(createElement(GpuProcessPanel, {
      host: 'gpu-lab', uuid: first.uuid, points: [point], now: 101_000, onInspect,
    }));
    expect(html).toContain('李同学');
    expect(html).toContain('vision-train');
    expect(html).toContain('容器未绑定');
    expect(html).toContain('3 小时 12 分');
  });

  it('anonymizes processes and hides identifiers on public displays', () => {
    const jobs = [
      { uuid: first.uuid, pid: 101, user: 'root', used_mb: 20 * 1024, runtime_s: 600,
        process_name: 'python', container_state: 'docker' as const, container_ref: 'aaaaaaaaaaaa',
        container_name: 'vision-train', owner: { source: 'container' as const, display_name: '李同学' } },
    ];
    const html = renderToStaticMarkup(createElement(GpuProcessPanel, {
      host: 'gpu-lab', uuid: first.uuid, points: [sample(1, { jobs })], now: 101_000, privacy: true,
    }));
    expect(html).toContain('匿名');
    expect(html).not.toMatch(/李同学|vision-train|python|PID 101|aaaaaaaaaaaa/);
  });

  it('states why processes are unavailable instead of claiming the card is free', () => {
    const failed = renderToStaticMarkup(createElement(GpuProcessPanel, {
      host: 'gpu-lab', uuid: first.uuid, points: [sample(1, { jobs_quality: 'error', jobs: undefined })], now: 101_000,
    }));
    expect(failed).toContain('作业查询失败');
    expect(failed).toContain('无法确认空闲');
    const empty = renderToStaticMarkup(createElement(GpuProcessPanel, {
      host: 'gpu-lab', uuid: first.uuid, points: [sample(1, { jobs: [] })], now: 101_000,
    }));
    expect(empty).toContain('未观测到 GPU 作业');
  });

  it('never blames root for an unresolved owner and keeps the raw system account separate', () => {
    const job = { uuid: first.uuid, pid: 7, user: 'root', used_mb: 1024,
      container_state: 'docker' as const, container_ref: 'cccccccccccc', container_name: 'mystery',
      owner: { source: 'unknown' as const } };
    expect(ownerLabel(job)).toBe('归属未知');
    const html = renderToStaticMarkup(createElement(GpuProcessPanel, {
      host: 'gpu-lab', uuid: first.uuid, points: [sample(1, { jobs: [job] })], now: 101_000,
    }));
    expect(html).toContain('归属未知');
    expect(html).toContain('系统账号');
    expect(html).toContain('root');
  });

  it('hides active job rows on a stale frame and after failed sampling', () => {
    const jobs = [{ uuid: first.uuid, pid: 55, user: 'root', used_mb: 1024,
      container_state: 'host' as const, owner: { source: 'account' as const, display_name: '张同学' } }];
    const staleView = processView([sample(1, { jobs })], 200_000, first.uuid);
    expect(staleView.issue).toBe('作业数据过期');
    expect(staleView.jobs).toBeNull();
    const html = renderToStaticMarkup(createElement(GpuProcessPanel, {
      host: 'gpu-lab', uuid: first.uuid, points: [sample(1, { jobs })], now: 200_000,
    }));
    expect(html).toContain('作业数据过期');
    expect(html).not.toContain('张同学');
    expect(html).not.toContain('PID 55');
  });

  it('keeps a positive total when the visible process list is hidden from an observer', () => {
    const point = sample(1, { jobs: [], gpus: [{ ...first, jobs_total: 3 }, second] });
    const view = processView([point], 101_000, first.uuid);
    expect(view.total).toBe(3);
    const html = renderToStaticMarkup(createElement(GpuProcessPanel, {
      host: 'gpu-lab', uuid: first.uuid, points: [point], now: 101_000,
    }));
    expect(html).toContain('共 3 个进程，当前无可见明细');
    expect(html).not.toContain('未观测到 GPU 作业');
  });

  it('shows the observer total when the job list is withheld entirely', () => {
    const point = sample(1, { jobs: undefined, jobs_quality: 'ok', gpus: [{ ...first, jobs_total: 4 }, second] });
    const view = processView([point], 101_000, first.uuid);
    expect(view.jobs).toBeNull();
    expect(view.issue).toBeNull();
    expect(view.total).toBe(4);
    const html = renderToStaticMarkup(createElement(GpuProcessPanel, {
      host: 'gpu-lab', uuid: first.uuid, points: [point], now: 101_000,
    }));
    expect(html).toContain('共 4 个进程，当前无可见明细');
    expect(html).not.toContain('等待作业归属更新');
  });

  it('offers a keyboard-focusable bind action only when a handler is present and not private', () => {
    const job = { uuid: first.uuid, pid: 9, user: 'root', used_mb: 1024,
      container_state: 'docker' as const, container_ref: 'dddddddddddd', container_name: 'exp-09',
      owner: { source: 'unclaimed' as const } };
    const withHandler = renderToStaticMarkup(createElement(GpuProcessPanel, {
      host: 'gpu-lab', uuid: first.uuid, points: [sample(1, { jobs: [job] })], now: 101_000, onInspect: vi.fn(),
    }));
    expect(withHandler).toContain('gpu-process-bind');
    expect(withHandler).toContain('aria-label="绑定容器 exp-09"');
    const noHandler = renderToStaticMarkup(createElement(GpuProcessPanel, {
      host: 'gpu-lab', uuid: first.uuid, points: [sample(1, { jobs: [job] })], now: 101_000,
    }));
    expect(noHandler).not.toContain('gpu-process-bind');
    const privateView = renderToStaticMarkup(createElement(GpuProcessPanel, {
      host: 'gpu-lab', uuid: first.uuid, points: [sample(1, { jobs: [job] })], now: 101_000, onInspect: vi.fn(), privacy: true,
    }));
    expect(privateView).not.toContain('gpu-process-bind');
    expect(privateView).not.toContain('exp-09');
  });
});
