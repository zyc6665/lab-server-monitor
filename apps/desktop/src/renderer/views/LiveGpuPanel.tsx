import { createContext, useContext, useEffect, useId, useRef } from 'react';
import { ArrowUpRight, Cpu, Thermometer } from 'lucide-react';
import { formatNumber, formatPercent, formatTime } from '../bridge';
import type { LiveSample } from '../telemetry';
import { classifyCard, jobsIssue } from './resource-watch';
import {
  ageLabel, displayCards, freeMemory, liveFrame, snapshotQuality, timeRange, timeTrace, usableGpu,
  type DisplayCard, type GpuSnapshot,
} from './live-data';
import './live-gpu.css';

export function gib(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  if (value > 0 && value < 102.4) return `${formatNumber(value)} MiB`;
  return `${formatNumber(value / 1024, value % 1024 === 0 ? 0 : 1)} GiB`;
}

function clock(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString('zh-CN', { hour12: false });
}

export function SampleStatus({ points, now, pulse = false }: { points: LiveSample[]; now: number; pulse?: boolean }) {
  const { latest, reading, fresh, status, degraded } = liveFrame(points, now);
  const lamp = useRef<HTMLElement>(null);
  const sequence = latest && `${latest.stream}/${latest.seq}`;
  const prior = useRef(sequence);
  useEffect(() => {
    if (fresh && prior.current && prior.current !== sequence && pulse) lamp.current?.classList.add('is-new');
    prior.current = sequence;
  }, [fresh, pulse, sequence]);
  if (!latest) return <span className="gpu-status">巡检快照</span>;
  const timestamp = (reading ?? latest).sampled_at;
  const mode = `${latest.source} · ${latest.interval_ms / 1000} 秒`;
  return <span className="gpu-status" data-tone={!fresh ? 'stale' : degraded || latest.quality === 'partial' ? 'warn' : 'ok'}
    title={`${mode} · 序号 ${latest.seq} · 采样于 ${formatTime(new Date(timestamp).toISOString())}`}>
    <i key={sequence} ref={lamp} aria-hidden="true" />
    {status} · {ageLabel(timestamp, now)}
  </span>;
}

interface Trace {
  label: string;
  color: string;
  read(point: LiveSample): number | null | undefined;
}

export const PlotContext = createContext<{ minutes: number; cursor: number | null; move(value: number | null): void } | null>(null);

export function LivePlot({ points: history, traces }: { points: LiveSample[]; traces: Trace[] }) {
  const gradient = useId();
  const view = useContext(PlotContext);
  const cutoff = (history.at(-1)?.sampled_at ?? 0) - (view?.minutes ?? 10) * 60_000;
  const points = history.filter(point => point.sampled_at >= cutoff);
  const { start, end } = timeRange(points);
  const cursor = view?.cursor;
  const position = cursor != null && cursor >= start && cursor <= end ? (cursor - start) / (end - start) : null;
  const nearest = position == null ? undefined : points.reduce<LiveSample | undefined>((best, point) =>
    !best || Math.abs(point.sampled_at - cursor!) < Math.abs(best.sampled_at - cursor!) ? point : best, undefined);
  const inspected = nearest && nearest.quality !== 'error' && Math.abs(nearest.sampled_at - cursor!) <= nearest.interval_ms * .6 ? nearest : null;
  const paths = traces.map(trace => ({ ...trace, ...timeTrace(points, trace.read) }));
  const waiting = points.length < 2;
  const empty = paths.every(trace => !trace.path);
  return <div className="gpu-plot">
    <div className="gpu-axis"><span>100%</span><span>50%</span><span>0%</span></div>
    <svg role="img" aria-label={`${traces.map(trace => trace.label).join('、')}利用率，${clock(start)} 至 ${clock(end)}`}
      viewBox="0 0 600 100" preserveAspectRatio="none" onPointerLeave={() => view?.move(null)}
      onPointerMove={event => {
        const rect = event.currentTarget.getBoundingClientRect();
        view?.move(start + (event.clientX - rect.left) / rect.width * (end - start));
      }}>
      <path d="M0 0H600 M0 50H600 M0 100H600 M150 0V100 M300 0V100 M450 0V100" fill="none" stroke="var(--border)" vectorEffect="non-scaling-stroke" />
      {paths.map(({ color, path, area, tip, label }, index) => <g key={label} color={color}>
        <defs><linearGradient id={`${gradient}-${index}`} x2="0" y2="1" gradientUnits="objectBoundingBox">
          <stop stopColor="currentColor" stopOpacity=".32" /><stop offset="1" stopColor="currentColor" stopOpacity=".03" />
        </linearGradient></defs>
        <path d={area} fill={`url(#${gradient}-${index})`} />
        <path className="gpu-trace" d={path} fill="none" stroke="currentColor" strokeLinejoin="round" strokeWidth="2" vectorEffect="non-scaling-stroke" />
        {tip && <path d={`M${tip.left} ${tip.top}h.01`} stroke="currentColor" strokeLinecap="round" strokeWidth="6" vectorEffect="non-scaling-stroke" />}
      </g>)}
      {position != null && <path d={`M${position * 600} 0v100`} stroke="var(--text)" strokeDasharray="4 3" vectorEffect="non-scaling-stroke" />}
    </svg>
    {position != null && <output className="gpu-inspect">{inspected ? `${clock(inspected.sampled_at)} · ${traces.map(trace => `${trace.label} ${formatPercent(trace.read(inspected))}`).join(' · ')}` : '采样空档'}</output>}
    {(waiting || empty) && <span className="gpu-wait">{waiting ? '正在积累数据' : '暂无有效读数'}</span>}
    <div className="gpu-ticks"><span>{clock(start)}</span><span>{clock(end)}</span></div>
  </div>;
}

export function throttleLabel(mask: number | undefined | null) {
  if (mask == null) return '未知';
  const reasons = ['空闲', '应用限频', '功率限制', '硬件减速', '同步限频', '温度限制', '硬件过热', '供电限制', '显示时钟'];
  return reasons.filter((_, index) => mask & (1 << index)).join('、') || (mask ? `0x${mask.toString(16)}` : '无');
}

function GpuCard({ card, points, reading, now, privacy }: { card: DisplayCard; points: LiveSample[]; reading?: LiveSample; now: number; privacy?: boolean }) {
  const free = freeMemory(card);
  const current = points.at(-1)?.gpus.find(gpu => gpu.uuid === card.uuid);
  const state = current && classifyCard(points, current, now);
  const issue = reading && jobsIssue(reading, now);
  const jobs = !issue && card.uuid && !card.missing ? reading?.jobs?.filter(job => job.uuid === card.uuid) : undefined;
  const label = card.index === null ? '盘点设备' : `GPU ${card.index}`;
  const owners = jobs?.map(job => `${job.user} · PID ${job.pid} · ${gib(job.used_mb)}`).join('，');
  // Prefer the collector's full-card count so filtered member/observer views
  // never report zero when the card actually has running processes.
  const total = jobs ? (card.jobs_total ?? jobs.length) : (card.jobs_total ?? null);
  return <article className="gpu-card" data-missing={card.missing || undefined}>
    <header><b title={privacy ? undefined : card.uuid}><Cpu size={16} />{label}</b>
      <span><Thermometer size={15} />{card.temperature == null ? '—' : `${card.temperature} °C`}</span></header>
    <span className="gpu-name" title={card.name}>{card.name || '型号未知'}</span>
    <div className="gpu-rate"><strong>{formatPercent(card.util)}</strong><span className={state === '硬件风险' ? 'offline' : undefined}>{card.missing ? '本轮缺测' : state ?? '计算利用率'}</span></div>
    {points.length > 0 && <LivePlot points={points} traces={[{ label, color: 'var(--channel)',
      read: point => point.gpus.find(gpu => gpu.uuid === card.uuid)?.util }]} />}
    <div className="gpu-vram"><span>已用显存</span><b>{gib(card.used_mb)} / {gib(card.total_mb)}</b></div>
    {free !== null && card.used_mb !== null && card.total_mb !== null
      ? <meter aria-label={`${label} 显存占用 (MiB)`} min={0} max={card.total_mb} value={card.used_mb} />
      : <div className="gpu-no-meter" />}
    <div className="gpu-vram"><span>剩余显存</span><b>{gib(free)}</b></div>
    {current && <details className="gpu-sensors">
      <summary>{current.power_w == null ? '功耗 —' : `${Math.round(current.power_w)} W`} · {current.clock_mhz == null ? '频率 —' : `${current.clock_mhz} MHz`}</summary>
      <div>功率上限 {current.power_limit_w == null ? '—' : `${current.power_limit_w} W`}</div>
      <div>显存读写忙碌 {formatPercent(current.bandwidth_pct)}</div>
      <div>PCIe {current.pcie_gen && current.pcie_width ? `Gen ${current.pcie_gen} × ${current.pcie_width}` : '—'}</div>
      <div>不可纠正 ECC {current.ecc_uncorrected ?? '—'}</div>
      <div>限频原因 · {throttleLabel(current.throttle_mask)}</div>
    </details>}
    <div className="gpu-jobs" title={privacy ? undefined : issue ?? owners}>{issue ?? (jobs ? total
      ? <>作业 · {!privacy && `${[...new Set(jobs.map(job => job.user))].join('、')} · `}{total} 进程</>
      : '未观测到 GPU 作业'
      : total != null && total > 0 ? <>作业 · {total} 进程（明细不可见）</>
        : total === 0 ? '未观测到 GPU 作业' : '作业归属未知')}</div>
  </article>;
}

export function LiveGpuPanel({ name, points, snapshot, now, onOpen, pulse, privacy }: {
  name: string; points: LiveSample[]; snapshot?: GpuSnapshot; now: number; onOpen?(): void; pulse?: boolean; privacy?: boolean;
}) {
  const { latest, reading, fresh } = liveFrame(points, now);
  const cards = displayCards(points, snapshot);
  const valid = latest ? (fresh ? latest.gpus.filter(usableGpu).length : 0) : snapshot?.valid_cards;
  const installed = snapshot?.inventory_at ? `已安装 ${snapshot.cards}` : `巡检识别 ${formatNumber(snapshot?.cards)}`;
  const inspected = formatTime(snapshot?.collected_at);
  return <section aria-label={`${name} 逐卡监控`} className="gpu-panel" data-stale={latest && !fresh ? '' : undefined}>
    <header className="gpu-title">
      {onOpen ? <button type="button" onClick={onOpen}><b title={name}>{name}</b><ArrowUpRight size={16} /></button> : <b title={name}>{name}</b>}
      <SampleStatus points={points} now={now} pulse={pulse} />
    </header>
    <div className="gpu-caption">
      <span title={`资产盘点 ${formatTime(snapshot?.inventory_at)}`}>{installed} · {latest ? '实时' : '巡检'}有效 {formatNumber(valid)} 张</span>
      <span>{latest ? `${latest.source} · ${latest.interval_ms / 1000} 秒 · ${clock((reading ?? latest).sampled_at)}`
        : `${snapshotQuality[snapshot?.quality ?? ''] ?? ''} ${inspected}`}</span>
    </div>
    {cards.length ? <div className="gpu-grid">{cards.map((card, index) =>
      <GpuCard key={card.uuid ?? `snapshot-${index}`} card={card} points={points} reading={reading} now={now} privacy={privacy} />)}</div>
      : <div className="gpu-empty">暂无逐卡数据</div>}
    <footer className="gpu-caption">
      <span>{snapshot?.tflops ? `FP16 理论峰值 ${formatNumber(snapshot.tflops, 1)} TFLOPS` : '理论峰值未知'}</span>
      <span>{latest && !fresh ? '已保留历史读数' : '调度分配未知'}</span>
    </footer>
  </section>;
}
