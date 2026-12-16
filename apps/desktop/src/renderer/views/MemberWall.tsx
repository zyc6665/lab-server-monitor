/**
 * Member-facing monitoring wall.
 *
 * Ordinary lab members get the same big-screen GPU board, but driven only by
 * the member-scoped endpoints: `/api/my/hosts` (their linked hosts) and
 * `/api/my/telemetry` (host samples whose job list is already projected to the
 * member's own jobs). No fleet-wide admin API is requested.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { EyeOff, Maximize, Minimize, TriangleAlert } from 'lucide-react';
import type { HostsResponse, ReservationData } from '../api-types';
import { feedStateLabel, useFeedState } from '../events';
import { usePolled } from '../usePoll';
import { useTelemetry } from '../telemetry';
import { GpuMatrix } from './GpuMatrix';
import type { GpuSnapshot } from './live-data';
import './monitor-wall.css';

interface MemberSummaryPayload {
  reservations?: ReservationData;
}

export function MemberWall(props: { hidden?: boolean; onOpenHost?(name: string): void }): React.JSX.Element {
  const fleet = usePolled<HostsResponse>('/api/my/hosts', 30_000);
  const summary = usePolled<MemberSummaryPayload>('/api/my/summary?jobs=1', 30_000);
  const feedState = useFeedState();
  const { series, now } = useTelemetry('self');
  const hosts = fleet.data?.hosts ?? [];
  const snapshots = useMemo(() => new Map<string, GpuSnapshot>(), []);
  const wall = useRef<HTMLElement>(null);
  const [active, setActive] = useState<string | null>(null);
  const [device, setDevice] = useState<string | undefined>();
  const [privacy, hide] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [fullError, setFullError] = useState(false);
  const masked = privacy || fullscreen;

  useEffect(() => {
    const sync = () => setFullscreen(document.fullscreenElement === wall.current);
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, []);

  async function toggleFullscreen(): Promise<void> {
    setFullError(false);
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else {
        hide(true);
        await wall.current?.requestFullscreen();
      }
    } catch {
      setFullError(true);
    }
  }

  const activeName = active && hosts.some(host => host.name === active) ? active : hosts[0]?.name;
  const time = new Date(now);
  const online = hosts.filter(host => host.online).length;

  return <main ref={wall} className="wall member-wall">
    <header className="wall-heading">
      <section className="wall-tools wall-view">
        <span className="wall-kicker">LAB GPU</span>
        <span>{hosts.length ? `${online} / ${hosts.length} 台主机在线` : '正在同步主机…'}</span>
      </section>
      <div><h1>实验室监控大屏</h1><span>LAB GPU MONITOR</span></div>
      <section className="wall-tools">
        <span className="wall-kicker">{feedStateLabel(feedState)}</span>
        <time className="wall-clock" dateTime={time.toISOString()}>{time.toLocaleTimeString('zh-CN', { hour12: false })}</time>
        <button type="button" aria-label="隐藏作业身份和告警标题" title="隐藏作业身份和告警标题"
          aria-pressed={privacy} onClick={() => hide(!privacy)}><EyeOff size={16} /></button>
        <button type="button" title={fullscreen ? '退出全屏 (Esc)' : '全屏显示'}
          aria-label={fullscreen ? '退出全屏' : '全屏显示'} onClick={() => void toggleFullscreen()}>
          {fullscreen ? <Minimize size={16} /> : <Maximize size={16} />}
        </button>
      </section>
    </header>
    {fullError && <div className="wall-error" role="status">无法切换全屏，请检查窗口状态。</div>}
    {fleet.error ? <div role="status" className="wall-error"><TriangleAlert size={16} />{fleet.error}</div> : null}
    <GpuMatrix
      hosts={fleet.data?.hosts ?? null}
      series={series}
      snapshots={snapshots}
      bookings={summary.data?.reservations?.items}
      now={now}
      active={activeName}
      device={device}
      privacy={masked}
      ranges={null}
      onPick={(name, uuid) => { setActive(name); setDevice(uuid); }}
      onOpen={(name) => props.onOpenHost?.(name)} />
  </main>;
}
