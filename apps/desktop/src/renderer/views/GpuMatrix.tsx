import { memo, useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowUpRight, CalendarClock, Cpu, Gauge, Layers, MemoryStick, Server, Zap } from 'lucide-react';
import type { HostSummaryRow, ReservationData } from '../api-types';
import { formatNumber, formatPercent } from '../bridge';
import type { LiveSample } from '../telemetry';
import { gib, LivePlot, SampleStatus, throttleLabel } from './LiveGpuPanel';
import { GpuProcessPanel } from './GpuProcessPanel';
import { freeMemory, memoryPercent, timeTrace, type GpuSnapshot } from './live-data';
import { matrixRow, matrixTotals, processSummary, type MatrixRow } from './wall-data';
import './gpu-matrix.css';

type Tile = MatrixRow['cards'][number];
interface MatrixProps {
  hosts: HostSummaryRow[] | null;
  series: Record<string, LiveSample[]>;
  snapshots: Map<string, GpuSnapshot>;
  bookings?: ReservationData['items'];
  now: number;
  peak?: number;
  active?: string;
  device?: string;
  ranges: ReactNode;
  privacy?: boolean;
  onPick(name: string, uuid?: string): void;
  onOpen(name: string): void;
  onInspect?(host: string, containerRef: string, containerName?: string): void;
}

function tileKey({card}: Tile, index: number) {
  return card.uuid ?? `slot-${card.index ?? 'unknown'}-${index}`;
}

function label(tile: Tile) {
  if (tile.state === '空闲候选' && !tile.idle) return '低负载';
  return tile.state;
}

function measure(value: number | null | undefined, unit: string) {
  return value == null ? '—' : Math.round(value) + unit;
}

const MiniTrend = memo(function MiniTrend({points, uuid}: {points: LiveSample[]; uuid: string}) {
  const cutoff = (points.at(-1)?.sampled_at ?? 0) - 60000;
  const recent = points.slice(-61).filter(point => point.sampled_at >= cutoff);
  const {path, area} = timeTrace(recent, p => p.gpus.find(g => g.uuid === uuid)?.util);
  return <svg className="matrix-trend" aria-hidden="true" viewBox="0 0 600 100" preserveAspectRatio="none">
    <path d={area} fill="currentColor" opacity=".15"/>
    <path d={path} stroke="currentColor" strokeWidth="1.6" fill="none" vectorEffect="non-scaling-stroke"/>
  </svg>;
});

function MatrixCell({row, tile, selected, onPick, allowOwners}: {
  row: MatrixRow; tile: Tile; selected: boolean; onPick(): void; allowOwners: boolean;
}) {
  const {card, allocation, valid, jobs} = tile;
  const {fresh, latest, points} = row;
  const memory = freeMemory(card) === null ? null : 100 * card.used_mb! / card.total_mb!;
  const risk = tile.state === '硬件风险';
  const state = label(tile);
  const number = card.index == null ? '—' : String(card.index).padStart(2, '0');
  const temp = card.missing ? '—' : measure(card.temperature, '°');
  const watts = card.missing ? '—' : measure(card.power_w, ' W');
  const summary = tile.summary ? processSummary(tile.processes, tile.jobsTotal, allowOwners) : null;
  const jobText = summary ?? (jobs != null ? `${formatNumber(jobs)} 进程` : '进程未知');
  const detail = [row.host.name, 'GPU ' + number, card.name, state, allocation, '利用率 ' + formatPercent(card.util),
    '显存 ' + formatPercent(memory), temp, watts, '进程 ' + formatNumber(jobs),
    !card.missing && '限频 ' + throttleLabel(card.throttle_mask)].filter(Boolean).join(' · ');
  const previous = useRef(fresh);
  const recovered = fresh && !previous.current;
  useEffect(() => { previous.current = fresh; }, [fresh]);
  return <button type="button" className="matrix-cell" aria-pressed={selected} onClick={onPick}
    title={detail} aria-label={detail} data-tone={!fresh || card.missing ? 'stale' : risk ? 'risk'
      : tile.idle ? 'idle' : tile.state === '资源紧张' ? 'warn' : undefined}>
    <span className="matrix-cell-top"><b>#{number}</b><span>{temp}</span></span>
    <strong>{card.missing ? '缺测' : measure(card.util, '%')}</strong>
    {card.uuid && !card.missing ? <MiniTrend points={points} uuid={card.uuid}/> : <i className="matrix-trend"/>}
    <span className="matrix-vram">显存 <b>{measure(memory,'%')}</b></span>
    <span className="matrix-track"><i style={{width: (memory ?? 0) + '%'}} /></span>
    <span className="matrix-extra">{watts} · {jobText}</span>
    <span className="matrix-state">{allocation && <CalendarClock/>}{risk || !valid ? state : allocation || state}</span>
    {valid && latest && <i key={latest.stream + latest.seq} className={recovered ? 'matrix-recovery' : 'matrix-flash'}/>}
  </button>;
}

function MatrixDetail({row, tile, onOpen, ranges, now, privacy, onInspect}: {
  row: MatrixRow; tile?: Tile; onOpen(): void; ranges: ReactNode; now: number;
  privacy?: boolean; onInspect?(host: string, containerRef: string, containerName?: string): void;
}) {
  const {host, points, reading, latest, fresh} = row;
  const card = tile?.card;
  const title = card ? 'GPU ' + (card.index ?? '—') : '主机负载';
  const [tab, setTab] = useState<'trend' | 'process'>('trend');
  const read = (p: LiveSample) => p.gpus.find(device => device.uuid === card?.uuid);
  const traces = [
    {label: 'CPU', color: 'var(--ok)', read: (p: LiveSample) => p.cpu},
    ...(card?.uuid ? [
      {label: 'GPU', color: 'var(--beam)', read: (p: LiveSample) => read(p)?.util},
      {label: '显存', color: 'var(--spark)', read: (p: LiveSample) => {
        const gpu = read(p);
        return gpu ? memoryPercent([gpu]) : null;
      }},
    ] : []),
  ];
  const showProcess = tab === 'process' && !!card?.uuid;
  return <section className="wall-panel matrix-detail" data-frozen={!!latest && !fresh || undefined}>
    <div className="matrix-info">
      <button type="button" onClick={onOpen} title={'查看 ' + host.name + ' 详情'}><b>{host.name}</b><ArrowUpRight/></button>
      <strong>{title} · {tile ? label(tile) : row.status}</strong>
      <span title={card?.name}>{card?.name || '型号未知'}</span>
      <SampleStatus points={points} now={now} pulse/>
      {latest && !fresh && <span>已冻结历史读数</span>}
      <div className="matrix-tabs" role="group" aria-label="详情视图">
        <button type="button" aria-pressed={tab === 'trend'} onClick={() => setTab('trend')}>趋势</button>
        <button type="button" aria-pressed={tab === 'process'} onClick={() => setTab('process')}>进程</button>
      </div>
    </div>
    <div className="matrix-history" data-tab={tab}>
      {showProcess ? <GpuProcessPanel host={host.name} uuid={card!.uuid} points={points} now={now}
        privacy={privacy} onInspect={onInspect} compact /> : <>
        <div className="matrix-traces">
          {traces.map(trace => <span key={trace.label} style={{color:trace.color}}>
            {trace.label} <b>{formatPercent(reading && fresh ? trace.read(reading) : null)}</b></span>)}
          {ranges}
        </div>
        {latest ? <LivePlot points={points} traces={traces}/> : <div className="wall-empty">等待实时采样</div>}
      </>}
    </div>
    <div className="matrix-metrics">
      <span>剩余显存 <b>{gib(card && freeMemory(card))}</b></span>
      <span>功耗 <b>{measure(!card?.missing ? card?.power_w : null, ' W')}</b></span>
      <span>进程 <b>{row.jobStatus ?? formatNumber(tile?.jobs)}</b></span>
      <span>限频 <b>{throttleLabel(!card?.missing ? card?.throttle_mask : null)}</b></span>
      <span>预约 <b>{tile?.allocation ?? (tile?.bookingKnown ? '当前无' : '未知')}</b></span>
    </div>
  </section>;
}

export function GpuMatrix({hosts, series, snapshots, bookings, now, peak, active, device, ranges, privacy, onPick, onOpen, onInspect}: MatrixProps) {
  const rows = (hosts ?? []).map(host => matrixRow(host, series[host.name] ?? [], snapshots.get(host.name), now, bookings));
  const totals = matrixTotals(rows);
  const selected = rows.find(row => row.host.name === active);
  const target = selected?.cards.find((tile,index) => tileKey(tile,index) === device) ?? selected?.cards[0];
  const board = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const container = board.current;
    const row = container?.querySelector<HTMLElement>('[data-active]');
    if (!row || !container) return;
    if (row.offsetTop < container.scrollTop) container.scrollTop = row.offsetTop;
    else if (row.offsetTop + row.offsetHeight > container.scrollTop + container.clientHeight) {
      container.scrollTop = row.offsetTop + row.offsetHeight - container.clientHeight;
    }
  }, [active]);
  const stats = [
    {name:'巡检在线', icon:Server, value:hosts ? hosts.filter(h => h.online).length : '—', unit:hosts ? '/ ' + hosts.length + ' 台' : ''},
    {name:'有效 GPU', icon:Cpu, value:totals.total ? totals.valid : '—', unit:totals.total ? '/ ' + totals.total + ' 张' : ''},
    {name:'空闲候选', icon:Layers, value:formatNumber(totals.idle), unit:'张', hint:'连续 3 分钟低负载且无作业，排除已预约及维护中的设备。仅统计可确认的卡。'},
    {name:'有效卡显存', icon:MemoryStick, value:formatPercent(totals.memory), unit:''},
    {name:'FP16 理论峰值', icon:Zap, value:peak ? formatNumber(peak >= 1000 ? peak / 1000 : peak, peak >= 1000 ? 2 : 1) : '—', unit:peak && peak >= 1000 ? 'PFLOPS' : 'TFLOPS'},
  ];
  return <>
    <section className="matrix-stats" aria-label="集群概况">{stats.map(({name,icon:Icon,value,unit,hint}) =>
      <div className="wall-panel matrix-stat" key={name} title={hint}>
        <span><Icon/>{name}</span><strong>{value} <small>{unit}</small></strong>
      </div>)}</section>
    <section className="wall-panel matrix-rack" aria-label="逐卡监控">
      <h2><Gauge/>GPU 矩阵 <small>利用率 · 近 1 分钟</small><span>{rows.filter(r => r.fresh).length} / {rows.length} 台实时采样</span></h2>
      <div className="matrix-board" ref={board}>
        {rows.map(row => {
          const {host, cards, fresh} = row;
          const models = [...new Set(cards.map(({card}) => card.name).filter(Boolean))].join(' / ');
          const valid = cards.filter(tile => tile.valid).length;
          return <div key={host.name} className="matrix-node" data-active={row === selected || undefined}>
            <button className="matrix-host" type="button" title={host.name + ' · ' + models} onClick={() => onPick(host.name)}>
              <strong>{host.name}</strong><span>{models.replace(/NVIDIA |GeForce /g,'') || '—'}</span>
              <span className={fresh && valid === cards.length ? 'online' : 'warning'}>
                {host.silenced ? '维护中' : fresh && valid < cards.length ? '部分缺测' : row.status} · {valid}/{cards.length}
              </span>
            </button>
            <div className="matrix-tiles">
              {cards.map((tile,index) => <MatrixCell key={tileKey(tile,index)} row={row} tile={tile}
                selected={target === tile} allowOwners={!privacy}
                onPick={() => onPick(host.name,tileKey(tile,index))}/>)}
              {!cards.length && <div className="wall-empty">暂无逐卡数据</div>}
            </div>
          </div>;
        })}
        {!rows.length && <div className="wall-empty">{hosts ? '尚未添加主机' : '正在同步集群…'}</div>}
      </div>
    </section>
    {selected && <MatrixDetail row={selected} tile={target} ranges={ranges} now={now} privacy={privacy}
      onInspect={onInspect} onOpen={() => onOpen(selected.host.name)}/>}
  </>;
}
