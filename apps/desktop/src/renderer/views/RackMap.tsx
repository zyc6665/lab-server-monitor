import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useEffect, useRef } from 'react';
import type { HostSummaryRow } from '../api-types';
import type { LiveSample } from '../telemetry';
import { ageLabel, liveFrame } from './live-data';
import { nodeState, rackPosition, RACK_PAGE } from './wall-data';

export const stateNames = { online: '在线', warning: '告警', offline: '离线' };

const lanes = [
  'M-8 129 H76 L152 164 H232 L314 202',
  'M-8 248 H74 L122 226 H196 L248 202',
  'M-8 277 H104 L144 259 H214 L302 218',
  'M-8 173 H48 L88 191 H174 L247 158',
  'M50 83 H122 L232 134 H309',
];

function Floor(): React.JSX.Element {
  return <>
    <defs>
      <pattern id="wall-mesh" width="74" height="34" patternUnits="userSpaceOnUse" x="-10" y="9">
        <path d="M0 0 74 34M74 0 0 34" stroke="var(--beam)" strokeOpacity=".19" strokeWidth=".7" />
        <circle cx="37" cy="17" r="1.35" fill="var(--beam)" opacity=".4" />
      </pattern>
      <radialGradient id="wall-fade">
        <stop offset="35%" stopColor="white" /><stop offset="100%" stopColor="white" stopOpacity="0" />
      </radialGradient>
      <mask id="wall-field"><rect width="720" height="360" fill="url(#wall-fade)" /></mask>
      <linearGradient id="rack-light" x2="0" y2="1">
        <stop stopColor="currentColor" stopOpacity="0" /><stop offset="100%" stopColor="currentColor" stopOpacity=".22" />
      </linearGradient>
      <linearGradient id="rack-lid" x2="1" y2=".4">
        <stop stopColor="var(--rack-top)" /><stop offset=".56" stopColor="var(--rack-reflection)" />
        <stop offset="1" stopColor="var(--rack-top)" />
      </linearGradient>
    </defs>
    <g mask="url(#wall-field)">
      <rect width="720" height="360" fill="url(#wall-mesh)" />
      <path d="M360 52 674 196 360 340 46 196Z" fill="var(--beam)" fillOpacity=".06" stroke="var(--beam)" opacity=".8" />
      <path d="M360 44 691 196 360 348 29 196Z" stroke="var(--beam)" fill="none" strokeDasharray="5 7" opacity=".7"/>
    </g>
    {[false, true].map(mirrored => <g key={String(mirrored)} transform={mirrored ? 'translate(720 0) scale(-1 1)' : undefined} fill="none" stroke="var(--beam)">
      {lanes.map((route, index) => <g key={route}>
        <path d={route} opacity=".25" />
        <path d={route} strokeWidth="2" pathLength="100" strokeDasharray="6 94" className={`wall-stream lane-${index}`} />
      </g>)}
      <path d="M44 88h12m-6-6v12M64 310h12m-6-6v12M115 46h12m-6-6v12" opacity=".75" />
      <path d="M12 236h48l31-14m-70 67h81l36-16M16 118h74l44 20" opacity=".32"/>
      <circle cx="91" cy="222" r="3" /><circle cx="138" cy="273" r="2" /><circle cx="134" cy="138" r="3" />
    </g>)}
  </>;
}

function Cabinet({ host, number, active, onPick, points, now }: {
  host: HostSummaryRow; number: number; active: boolean; onPick(): void; points: LiveSample[]; now: number;
}): React.JSX.Element {
  const state = nodeState(host);
  const { latest, fresh, status } = liveFrame(points, now);
  const stamp = latest ? `${status} · ${ageLabel(latest.sampled_at, now)}` : status;
  const label = `${number} · ${host.name} · 巡检${stateNames[state]} · ${stamp}`;
  const cpu = latest ? latest.cpu : host.online ? host.cpu_percent : null;
  const load = cpu != null ? Math.round(cpu / 10) : 0;
  const signal = useRef<SVGPathElement>(null);
  const sample = latest && `${latest.stream}/${latest.seq}`;
  const previous = useRef(sample);
  useEffect(() => {
    if (fresh && previous.current && previous.current !== sample) signal.current?.classList.add('is-new');
    previous.current = sample;
  }, [fresh, sample]);
  return <g className={`wall-cabinet ${latest && !fresh ? 'stale' : state}`} role="button" tabIndex={0} aria-pressed={active} aria-label={label}
    onClick={onPick} onKeyDown={event => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onPick(); }
    }}>
    <title>{label}</title>
    <path d="M0 -27 59 0 0 27 -59 0Z" fill="var(--rack-shadow)" />
    <path d="M0 -25 54 0 0 25 -54 0Z" fill="currentColor" fillOpacity=".1" stroke="currentColor" strokeOpacity=".65" />
    <g className="rack-shell">
      {active && <path d="M-46 -144H46V-58L0 -37 -46 -58Z" fill="url(#rack-light)" pointerEvents="none" />}
      <path d="M-46 -58 0 -37V21L-46 0Z" fill="var(--rack-front)" stroke="var(--rack-edge)" />
      <path d="M46 -58 0 -37V21L46 0Z" fill="var(--rack-side)" stroke="var(--rack-edge)" />
      <g transform="matrix(1 .4565 0 1 -42 -51)">
        {[0, 11, 22, 33].map(offset => <g key={offset} transform={`translate(0 ${offset})`}>
          <rect width="38" height="8" rx="1" fill="var(--rack-slit)" />
          <path d="M3 4h18m5 0h2" stroke="var(--rack-edge)" strokeWidth="2.5" strokeDasharray="1 2" />
          <rect x="31" y="3" width="4" height="2" rx=".5" fill="currentColor" />
        </g>)}
      </g>
      <g transform="matrix(1 -.4565 0 1 4 -30)">
        <path d="M2 16h34m-34 6h34m-34 6h34m-34 6h34m-34 6h34" strokeWidth="3" stroke="var(--rack-slit)" />
        <path d="M2 5h34" strokeWidth="5" stroke="var(--rack-edge)" strokeDasharray="2 1.5" />
        {load > 0 && <path d={`M2 5h${Math.min(load, 10) * 3.5}`} strokeWidth="5" stroke="currentColor" strokeDasharray="2 1.5" />}
      </g>
      <path className="rack-edge" d="M-46 -4 0 17 46 -4M-46 -54 0 -33 46 -54" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <path d="M0 -79 46 -58 0 -37 -46 -58Z" fill="url(#rack-lid)" stroke="currentColor" strokeWidth="1.4" />
      <path d="M0 -78 45 -58 0 -38 -45 -58Z" fill="currentColor" className="rack-tint" />
      <path d="M-32 -58 -19 -64M19 -52 32 -58" stroke="currentColor" opacity=".84" strokeWidth="2"/>
      <text x="0" y="-51" textAnchor="middle">{String(number).padStart(2, '0')}</text>
      <path className="wall-signal" key={sample} ref={signal}
        d="M0 -82 52 -58 0 -34 -52 -58Z" fill="none" stroke="currentColor" strokeWidth="2" pointerEvents="none" />
    </g>
  </g>;
}

export function RackMap({ visible, total, page, active, onPick, onPage, series, now }: {
  visible: HostSummaryRow[]; total: number; page: number; active: string | undefined;
  series: Record<string, LiveSample[]>; now: number;
  onPick(name: string): void; onPage(page: number): void;
}): React.JSX.Element {
  const pageCount = Math.ceil(total / RACK_PAGE);
  const scale = visible.length <= 4 ? 1.44 : visible.length <= 9 ? 1.17 : 1;
  return <div className="wall-map">
    <svg viewBox="0 0 720 360" role="group" aria-label="逻辑主机阵列，选择节点查看采样">
      <Floor />
      <g transform={`translate(360 180) scale(${scale}) translate(-360 -180)`}>
        {visible.map((host, index) => {
          const point = rackPosition(index, visible.length);
          return <g key={host.name} transform={`translate(${point.left} ${point.top})`}>
            <Cabinet host={host} number={page * RACK_PAGE + index + 1} active={active === host.name} onPick={() => onPick(host.name)}
              points={series[host.name] ?? []} now={now} />
          </g>;
        })}
      </g>
    </svg>
    {pageCount > 1 && <div className="wall-pager">
      <button type="button" aria-label="上一组主机" disabled={page === 0} onClick={() => onPage(page - 1)}><ChevronLeft /></button>
      {page + 1} / {pageCount}
      <button type="button" aria-label="下一组主机" disabled={page + 1 >= pageCount} onClick={() => onPage(page + 1)}><ChevronRight /></button>
    </div>}
  </div>;
}
