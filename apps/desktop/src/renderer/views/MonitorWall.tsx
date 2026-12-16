import { useEffect, useRef, useState } from 'react';
import { Activity, ArrowUpRight, BellRing, ChevronRight, Cpu, EyeOff, Grid2X2, Layers, Maximize, Minimize, Pause, Play, Server, TriangleAlert } from 'lucide-react';
import type { HostSummaryRow } from '../api-types';
import { formatNumber, formatPercent, formatTime } from '../bridge';
import type { FeedState } from '../events';
import { severityLabel } from '../nav';
import { loadPreference, savePreference } from '../preferences';
import { useTelemetry, type LiveSample } from '../telemetry';
import type { OperationsPayload } from './AdminHome';
import { LiveGpuPanel, LivePlot, PlotContext, SampleStatus } from './LiveGpuPanel';
import { GpuProcessPanel } from './GpuProcessPanel';
import { liveFrame, memoryPercent, snapshotQuality, usableGpu, type GpuSnapshot } from './live-data';
import { RackMap, stateNames } from './RackMap';
import { averageLoad, nextNode, nodeState, RACK_PAGE, rackSelection } from './wall-data';
import { GpuMatrix } from './GpuMatrix';
import './monitor-wall.css';

export interface WallCompute {
  totals?: { cards: number; vram_pct: number | null; vram_gb: number; tflops?: number };
  hosts?: GpuSnapshot[];
  idle_hosts: unknown[];
}

interface WallProps {
  hosts: HostSummaryRow[] | null;
  operations: OperationsPayload | null;
  compute: WallCompute | null;
  feedState: FeedState;
  failures: string[];
  onNavigate(screen: 'alerts' | 'hosts' | 'compute' | 'tasks' | 'disk' | 'users'): void;
  onOpenHost(name: string): void;
  onInspect?(host: string, containerRef: string, containerName?: string): void;
  onRetry(): void;
}

function Meter({ label, value }: { label: string; value: number | null }): React.JSX.Element {
  const filled = value === null ? 0 : Math.round(value / 4);
  return <div className="wall-meter">
    <span>{label}</span><b>{formatPercent(value)}</b>
    <div aria-hidden="true">{Array.from({ length: 25 }, (_, index) => <i className={index < filled ? 'on' : undefined} key={index} />)}</div>
  </div>;
}

function NodeLoads({ rows, active, page, onPick }: {
  rows: Array<ReturnType<typeof liveFrame> & { host: HostSummaryRow; expected: number }>;
  active?: string; page: number; onPick(name: string): void;
}) {
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const container = list.current;
    const target = container?.querySelector<HTMLElement>('[aria-pressed=true]');
    if (!container || !target) return;
    if (target.offsetTop < container.scrollTop) container.scrollTop = target.offsetTop;
    else if (target.offsetTop + target.offsetHeight > container.scrollTop + container.clientHeight) {
      container.scrollTop = target.offsetTop + target.offsetHeight - container.clientHeight;
    }
  }, [active, page]);
  return <section className="wall-nodes" aria-label="各主机实时负载">
    <div className="wall-columns" aria-hidden="true"><span>节点</span><span>采样</span><span>有效卡</span><span>CPU</span><span>GPU 均值</span><span>显存</span></div>
    <div className="wall-node-list" ref={list}>
      {rows.map(({ host, latest, fresh, status, expected }, index) => {
        const cards = fresh ? latest!.gpus.filter(usableGpu) : [];
        const count = Math.max(expected, latest?.gpus.length ?? 0);
        const quality = !latest ? '等待采样' : fresh && cards.length < count ? '部分缺测' : status;
        const gpu = cards.length ? cards.reduce((sum, card) => sum + card.util!, 0) / cards.length : null;
        const cpu = formatPercent(fresh ? latest?.cpu : null);
        const memory = formatPercent(memoryPercent(cards));
        const ratio = count ? `${cards.length}/${count}` : '—';
        const label = `${host.name} · ${quality} · 有效 ${ratio} · CPU ${cpu} · GPU ${formatPercent(gpu)} · 显存 ${memory}`;
        return <button key={host.name} type="button" className="wall-columns" title={label} aria-label={label}
          aria-pressed={host.name === active} onClick={() => onPick(host.name)}>
          <strong><i>{String(page * RACK_PAGE + index + 1).padStart(2, '0')}</i>{host.name}</strong>
          <span className={!fresh ? 'stale' : quality === '实时' ? 'online' : 'warning'}>{quality}</span>
          <span>{ratio}</span><span>{cpu}</span><span>{formatPercent(gpu)}</span><span>{memory}</span>
        </button>;
      })}
    </div>
  </section>;
}

function LoadChart({ host }: { host: HostSummaryRow }): React.JSX.Element {
  const measures = [
    { id: 'cpu', name: 'CPU', values: host.spark?.cpu ?? [] },
    { id: 'memory', name: '内存', values: host.spark?.memory ?? [] },
  ];
  const count = Math.max(...measures.map(measure => measure.values.length));
  if (count < 2) return <div className="wall-empty">等待更多历史采样</div>;
  return <div className="wall-plot">
    <div className="wall-axes"><span>100%</span><span>50%</span><span>0%</span></div>
    <svg viewBox="0 0 600 100" preserveAspectRatio="none" role="img" aria-label={`${host.name} CPU 和内存最近 ${count} 次有效采样，按采样顺序排列`}>
      <path d="M0 0H600M0 25H600M0 50H600M0 75H600M0 100H600" className="wall-grid" />
      {measures.map(({ id, name, values }) => {
        if (!values.length) return null;
        const start = (count - values.length) * 600 / (count - 1);
        const points = values.map((value, index) => [start + index * 600 / (count - 1), 100 - value]);
        const path = 'M' + points.map(point => point.join(' ')).join(' L');
        return <g key={id} className={`wall-${id}`}>
          <title>{name}：{values.map(value => formatPercent(value)).join(' / ')}</title>
          <defs><linearGradient id={`trace-${id}`} x2="0" y2="1">
            <stop stopColor="currentColor" stopOpacity=".28" /><stop offset="1" stopColor="currentColor" stopOpacity="0" />
          </linearGradient></defs>
          <path className="wall-trace" d={`${path} V100 H${start} Z`} fill={`url(#trace-${id})`} />
          <path className="wall-trace" d={path} stroke="currentColor" strokeWidth="2" fill="none" vectorEffect="non-scaling-stroke" />
          <circle cx="600" cy={points[points.length - 1][1]} r="3.5" fill="currentColor" />
        </g>;
      })}
    </svg>
    <div className="wall-ticks"><span>近 {count} 次有效采样</span><span>最近一次</span></div>
  </div>;
}

function NodeDetail({ host, number, onOpen, points, now, snapshot, focus }: {
  host: HostSummaryRow; number: number; onOpen(): void; points: LiveSample[]; now: number; snapshot?: GpuSnapshot; focus: boolean;
}): React.JSX.Element {
  const state = nodeState(host);
  const { latest, reading, fresh } = liveFrame(points, now);
  const cpu = latest ? reading?.cpu : host.online ? host.cpu_percent : null;
  const memory = latest ? reading?.memory : host.online ? host.memory_percent : null;
  const vram = latest ? memoryPercent(reading?.gpus ?? []) : host.online ? host.gpu_memory_percent : null;
  return <section className="wall-panel wall-detail" aria-label="选中主机" data-stale={latest && !fresh ? '' : undefined}>
    <div className="wall-info">
      <span className="wall-kicker">NODE {String(number).padStart(2, '0')} / 巡检</span>
      <button type="button" onClick={onOpen} title={`查看 ${host.name} 详情`}><strong>{focus ? '主机详情' : host.name}</strong><ArrowUpRight size={19} /></button>
      <div><span className={state}>{stateNames[state]}</span><span title={host.group ?? ''}>{host.group || '未分组'}</span></div>
      {snapshot?.quality && <small>GPU 巡检 · {snapshotQuality[snapshot.quality] ?? '未知'}</small>}
      <small>{formatTime(host.collected_at)}</small>
    </div>
    <div className="wall-history">
      <div className="wall-series">
        <b>{!latest ? '巡检趋势' : fresh ? '实时负载' : '历史负载'}</b>
        <span><i className="wall-cpu" />CPU <strong>{formatPercent(cpu)}</strong></span>
        <span><i className="wall-memory" />内存 <strong>{formatPercent(memory)}</strong></span>
        {!focus && <SampleStatus points={points} now={now} />}
      </div>
      {latest ? <LivePlot points={points} traces={[
        { label: 'CPU', color: 'var(--beam)', read: point => point.cpu },
        { label: '内存', color: 'var(--spark)', read: point => point.memory },
      ]} /> : <LoadChart key={host.name} host={host} />}
    </div>
    <div className="wall-local">
      <Meter label="巡检磁盘" value={host.online ? host.disk_percent : null} />
      <Meter label={latest ? '采样显存' : '巡检显存'} value={vram} />
    </div>
  </section>;
}

export function MonitorWall(props: WallProps): React.JSX.Element {
  const { operations, compute, failures } = props;
  const wall = useRef<HTMLElement>(null);
  const [minutes, setMinutes] = useState(10);
  const [cursor, move] = useState<number | null>(null);
  const [privacy, hide] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [fullError, setFullError] = useState(false);
  // Public/fullscreen displays are always anonymous, even if the manual toggle
  // was never flipped.
  const masked = privacy || fullscreen;
  const [hidden, setHidden] = useState(false);
  const [matrix, setMatrix] = useState(() => loadPreference('wall-view') === 'matrix');
  const [rotating, setRotating] = useState(false);
  const [device, setDevice] = useState<string | undefined>(() => loadPreference('wall-device') || undefined);
  const [historyHost, setHistoryHost] = useState<string>();
  useEffect(() => {
    const sync = () => setFullscreen(document.fullscreenElement === wall.current);
    const visibility = () => setHidden(document.hidden);
    document.addEventListener('fullscreenchange', sync);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      document.removeEventListener('fullscreenchange', sync);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, []);
  async function toggleFullscreen() {
    setFullError(false);
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else {
        hide(true);
        await wall.current?.requestFullscreen();
      }
    } catch { setFullError(true); }
  }
  function onNavigate(screen: Parameters<WallProps['onNavigate']>[0]) {
    if (!fullscreen) props.onNavigate(screen);
    else void document.exitFullscreen().then(() => props.onNavigate(screen));
  }
  function openHost(name: string) {
    if (!fullscreen) props.onOpenHost(name);
    else void document.exitFullscreen().then(() => props.onOpenHost(name));
  }
  const [selected, setSelected] = useState<string | null>(() => loadPreference('wall-active') || null);
  const [automatic, setAutomatic] = useState<string>();
  const hosts = props.hosts ?? [];
  const initial = rackSelection(hosts, selected ?? automatic ?? null).host;
  // Automatic rotation reads the live cache without downloading ten minutes of history on every step.
  const { series, now } = useTelemetry('all', rotating ? historyHost : initial?.name);
  const snapshots = new Map(compute?.hosts?.map(item => [item.name, item]));
  const samples = hosts.map(item => ({ host: item, expected: snapshots.get(item.name)?.cards ?? 0,
    ...liveFrame(series[item.name] ?? [], now) }));
  const priority = samples.find(item => !item.host.online || item.host.active_alert_count
    || (item.latest && (!item.fresh || item.latest.quality !== 'ok' || item.latest.gpus.length < item.expected)));
  const { host, page, visible } = rackSelection(hosts, selected ?? priority?.host.name ?? null);
  function pick(name: string, uuid?: string) {
    setRotating(false);
    setSelected(name);
    setDevice(uuid);
    savePreference('wall-active', name);
    savePreference('wall-device', uuid ?? '');
    move(null);
  }
  const next = nextNode(hosts, host?.name);
  useEffect(() => {
    if (!rotating || hidden || !next || next === host?.name || cursor !== null) return;
    const timer = setTimeout(() => {
      setDevice(undefined);
      setSelected(next);
    }, 15000);
    return () => clearTimeout(timer);
  }, [rotating, hidden, next, host?.name, cursor]);
  useEffect(() => {
    if (hosts.length && selected && host?.name !== selected) setSelected(null);
    if (!selected) setAutomatic(host?.name);
  }, [selected, host?.name, hosts.length]);
  const snapshot = host ? snapshots.get(host.name) : undefined;
  const points = host ? series[host.name] ?? [] : [];
  const hasCards = Boolean(snapshot?.cards || points.some(point => point.gpus.length));
  const focus = !matrix && hosts.length === 1 && hasCards;
  const online = hosts.filter(item => item.online).length;
  const summary = operations?.summary;
  const totals = compute?.totals;
  const percent = hosts.length ? online * 100 / hosts.length : null;
  const alerts = operations?.alerts.items ?? [];
  const live = samples.filter(item => item.fresh && item.latest);
  const streaming = samples.some(item => item.latest);
  const load = streaming ? live.map(({ host: item, latest }) => ({ ...item, online: true,
    cpu_percent: latest?.cpu ?? null, memory_percent: latest?.memory ?? null })) : hosts;
  const cards = live.flatMap(item => item.latest?.gpus ?? []);
  const flowing = props.feedState === 'open' && visible.some(item => liveFrame(series[item.name] ?? [], now).fresh);
  const time = new Date(now);
  const ranges = <section className="wall-tools wall-ranges" aria-label="实时曲线范围">
    {[1, 5, 10].map(value => <button type="button" key={value} aria-pressed={value === minutes}
      onClick={() => { move(null); setMinutes(value); }}>{value} 分</button>)}
  </section>;
  return <PlotContext.Provider value={{ minutes, cursor, move }}><main ref={wall} className="wall" data-matrix={matrix || undefined} data-live={flowing && !hidden ? '' : undefined} data-hidden={hidden || undefined}>
    <header className="wall-heading">
      <section className="wall-tools wall-view" aria-label="大屏视图">
        <button type="button" aria-label={matrix ? '机柜视图' : 'GPU 矩阵'} onClick={() => {
          savePreference('wall-view', matrix ? '' : 'matrix');
          setMatrix(!matrix);
          move(null);
        }}>{matrix ? <Server /> : <Grid2X2 />}{matrix ? '机柜视图' : 'GPU 矩阵'}</button>
        {!matrix && ranges}
      </section>
      <div><h1>集群监控中心</h1><span>CLUSTER MONITOR</span></div>
      <section className="wall-tools">
        <time className="wall-clock" dateTime={time.toISOString()}>{time.toLocaleTimeString('zh-CN', { hour12: false })}</time>
        {hosts.length > 1 && <button type="button" aria-pressed={rotating} aria-label="自动轮播主机"
          title={rotating ? '停止轮播' : '每 15 秒切换主机，手动选择会停止轮播'} onClick={() => {
            setHistoryHost(initial?.name);
            setRotating(!rotating);
          }}>{rotating ? <Pause /> : <Play />}<span>{rotating ? '15 秒' : '轮播'}</span></button>}
        <button type="button" aria-label="隐藏作业身份和告警标题" title="隐藏作业身份和告警标题" aria-pressed={privacy} onClick={() => hide(!privacy)}><EyeOff size={16} /></button>
        <button type="button" title={fullscreen ? '退出全屏 (Esc)' : '全屏值班'} aria-label={fullscreen ? '退出全屏' : '全屏值班'} onClick={toggleFullscreen}>
          {fullscreen ? <Minimize size={16} /> : <Maximize size={16} />}
        </button>
      </section>
    </header>
    {fullError && <div className="wall-error" role="status">无法切换全屏，请检查窗口状态。</div>}
    {failures.length > 0 ? <div role="status" className="wall-error">
      <TriangleAlert size={16} />{failures.join('、')}同步失败，已保留上次可用数据，正在自动重试
      <button type="button" onClick={props.onRetry}>重试</button>
    </div> : props.feedState === 'offline' && <div role="status" className="wall-error">
      <TriangleAlert size={16} />实时事件流断开，主机和告警每 30 秒刷新，算力每 60 秒刷新
    </div>}
    <div className="wall-overview">
      {matrix ? <GpuMatrix hosts={props.hosts} series={series} now={now} snapshots={snapshots} peak={totals?.tflops}
        bookings={failures.length ? undefined : operations?.reservations?.items}
        active={host?.name} device={device} privacy={masked} onPick={pick} onOpen={openHost}
        onInspect={masked ? undefined : props.onInspect}
        ranges={ranges} /> : <>
      <section className="wall-panel wall-health">
        <h2><Activity />{streaming ? `实时负载 · ${live.length} 台` : '巡检负载'}</h2>
        <button type="button" className="wall-uptime" onClick={() => onNavigate('hosts')}>
          <svg viewBox="0 0 200 136" aria-hidden="true">
            <path d="M23 125 A81 81 0 1 1 177 125" className="wall-track" />
            {percent !== null && <path d="M23 125 A81 81 0 1 1 177 125" className="wall-ring" pathLength="100" strokeDasharray={`${percent} 100`} />}
            <path d="M10 129 A95 95 0 1 1 190 129" stroke="var(--sub)" opacity=".6" strokeWidth="5" strokeDasharray="1 5" />
          </svg>
          <strong>{percent === null ? '—' : formatNumber(percent, percent === 100 ? 0 : 1)}{percent !== null && <small>%</small>}</strong>
          <span>巡检在线率</span>
        </button>
        <div className="wall-meters">
          <Meter label="CPU 均值" value={averageLoad(load, 'cpu_percent')} />
          <Meter label="内存均值" value={averageLoad(load, 'memory_percent')} />
          <Meter label={streaming ? '采样显存' : '巡检显存'} value={streaming ? memoryPercent(cards) : totals?.vram_gb ? totals.vram_pct : null} />
        </div>
        <button type="button" className="wall-next" onClick={() => onNavigate('compute')}>
          <Cpu size={16} />GPU {formatNumber(totals?.cards)} 张 <span>{streaming ? `有效 ${cards.filter(usableGpu).length} 张` : `空载 ${formatNumber(compute?.idle_hosts.length)} 台`}</span><ChevronRight />
        </button>
      </section>
      <section className="wall-center" aria-label="集群主机">
        {focus && host ? <>
          <LiveGpuPanel name={host.name} snapshot={snapshot} points={points} now={now} pulse privacy={masked}
            onOpen={() => openHost(host.name)} />
          <div className="wall-panel gpu-focus-process">
            <GpuProcessPanel host={host.name} points={points} now={now} privacy={masked} onInspect={masked ? undefined : props.onInspect} compact />
          </div>
        </> : <>
        <div className="wall-summary">
          <button type="button" onClick={() => onNavigate('hosts')}><Server />在线主机 <b>{props.hosts ? online : '—'}<small> / {props.hosts ? hosts.length : '—'}</small></b></button>
          <button type="button" onClick={() => onNavigate('hosts')}><Layers />离线主机 <b className={hosts.length > online ? 'offline' : ''}>{props.hosts ? hosts.length - online : '—'}</b></button>
          <button type="button" onClick={() => onNavigate('alerts')}><BellRing />活动告警 <b className={summary?.alerts_active ? 'warning' : ''}>{formatNumber(summary?.alerts_active)}</b></button>
        </div>
        {hosts.length ? <RackMap total={hosts.length} visible={visible} page={page} active={host?.name} series={series} now={now}
          onPick={pick} onPage={next => pick(hosts[next * RACK_PAGE].name)} />
          : <div className="wall-empty">{props.hosts ? '尚未添加主机' : failures.includes('主机') ? '主机清单不可用' : '正在同步集群…'}</div>}
        <div className="wall-legend">
          <span>巡检状态</span>
          {Object.entries(stateNames).map(([state, label]) => <span key={state}><i className={state} />{label}</span>)}
          {streaming && <span><i className="stale" />采样过期</span>}
        </div>
        {hosts.length > 1 && <NodeLoads rows={samples.slice(page * RACK_PAGE, (page + 1) * RACK_PAGE)}
          page={page} active={host?.name} onPick={pick} />}
        </>}
      </section>
      </>}
      <section className="wall-panel wall-alerts">
        <h2><BellRing />{focus ? `告警 · ${formatNumber(summary?.alerts_active)}` : '优先告警'}<button type="button" onClick={() => onNavigate('alerts')}>全部<ChevronRight /></button></h2>
        <div className="wall-counts"><span>待认领 <b>{formatNumber(summary?.alerts_unassigned)}</b></span><span>已超时 <b>{formatNumber(summary?.alerts_overdue)}</b></span></div>
        <div className="wall-events">
          {alerts.slice(0, 3).map(alert => {
            const target = hosts.find(item => item.name === alert.host);
            return <button type="button" key={alert.id} data-level={alert.severity}
              title={`${masked ? '告警' : alert.title} · ${target && !focus ? '定位到 ' + target.name : '查看告警'}`}
              aria-pressed={target ? target.name === host?.name : undefined}
              onClick={() => target && !focus ? pick(target.name) : onNavigate('alerts')}>
              <strong>{masked ? `告警 #${alert.id}` : alert.title}</strong>
              <span><b>{alert.host || '集群'}</b>{severityLabel(alert.severity)}</span>
            </button>;
          })}
          {!alerts.length && <div className="wall-empty">{operations ? '当前无活动告警' : failures.includes('告警') ? '告警数据不可用' : '正在读取告警…'}</div>}
        </div>
        <div className="wall-risks">
          {summary?.alerts_unconfirmed != null && <button type="button" onClick={() => onNavigate('alerts')}>送达未确认 <b>{summary.alerts_unconfirmed}</b></button>}
          <button type="button" onClick={() => onNavigate('tasks')}>任务异常 <b>{summary ? summary.tasks_failed + summary.tasks_overdue : '—'}</b></button>
          <button type="button" onClick={() => onNavigate('disk')}>磁盘风险 <b>{summary ? summary.disk_warning + summary.disk_critical : '—'}</b></button>
        </div>
      </section>
    </div>
    {!matrix && host && <NodeDetail host={host} number={page * RACK_PAGE + visible.indexOf(host) + 1} onOpen={() => openHost(host.name)}
      points={points} now={now} snapshot={snapshot} focus={focus} />}
    {!matrix && !focus && hasCards && host && <div className="wall-panel">
      <LiveGpuPanel name={host.name} snapshot={snapshot} points={points} now={now} privacy={masked} onOpen={() => openHost(host.name)} />
    </div>}
  </main></PlotContext.Provider>;
}
