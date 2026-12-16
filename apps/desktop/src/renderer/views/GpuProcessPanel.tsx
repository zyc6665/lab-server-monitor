/**
 * Per-card GPU process table shared by the matrix detail drawer and the
 * single-host focus panel. It only shows facts the server already resolved:
 * the host account, the container fact, and (for admins) the owner binding.
 *
 * Privacy mode is used on public displays and in fullscreen: names, accounts,
 * container references, PIDs and short process names disappear from both the
 * visible text and the accessible labels.
 */
import { ArrowUpRight } from 'lucide-react';
import type { LiveJob, LiveSample } from '../telemetry';
import { gib } from './LiveGpuPanel';
import { ageLabel, liveFrame } from './live-data';
import { jobsIssue } from './resource-watch';
import { OWNER_SOURCE_LABEL } from './wall-data';
import './gpu-process.css';

/** Human duration from the process start, e.g. `3 小时 12 分`. */
export function runtimeLabel(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '—';
  const total = Math.floor(seconds);
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  if (days) return `${days} 天 ${hours} 小时`;
  if (hours) return `${hours} 小时 ${minutes} 分`;
  return `${minutes} 分钟`;
}

/** What we know about where a process runs. */
export function containerLabel(job: Pick<LiveJob, 'container_state' | 'container_name' | 'container_ref'>): string {
  switch (job.container_state) {
    case 'host': return '宿主机';
    case 'docker': return job.container_name || (job.container_ref ? `容器 ${job.container_ref}` : '容器');
    case 'unresolved': return '未识别容器';
    case 'unsupported': return '暂不支持';
    default: return job.container_name || '—';
  }
}

/** Ownership basis label from the server-resolved owner. */
export function basisLabel(job: Pick<LiveJob, 'owner'>): string {
  const source = job.owner?.source ?? 'unknown';
  return OWNER_SOURCE_LABEL[source] ?? '归属未知';
}

/**
 * Display name of the person responsible, or a placeholder. This is the bound
 * owner only — never the raw system account, so an unresolved `root` process is
 * shown as 归属未知 rather than blamed on root.
 */
export function ownerLabel(job: Pick<LiveJob, 'owner'>): string {
  const source = job.owner?.source ?? 'unknown';
  if (source === 'unclaimed') return '待认领';
  if (job.owner?.display_name) return job.owner.display_name;
  if (job.owner?.account) return job.owner.account;
  if (source === 'shared') return '共享';
  if (source === 'conflict') return '待核对';
  return '归属未知';
}

export interface ProcessView {
  jobs: LiveJob[] | null;
  total: number | null;
  issue: string | null;
  sampledAt: number | null;
  gpuName: string;
}

/** Resolve the process rows for one card (or the whole host when uuid is unset). */
export function processView(points: LiveSample[], now: number, uuid?: string): ProcessView {
  const { latest, reading, fresh } = liveFrame(points, now);
  // A stale frame must never present an active job list, even if the last good
  // reading still carries jobs. `fresh` is false for stale/errored samples.
  const issue = !latest ? '等待作业归属更新' : !fresh ? '作业数据过期' : jobsIssue(latest, now);
  const all = !issue && reading?.jobs ? reading.jobs : null;
  const jobs = all ? (uuid ? all.filter(job => job.uuid === uuid) : all) : null;
  const gpu = uuid ? latest?.gpus.find(item => item.uuid === uuid) ?? reading?.gpus.find(item => item.uuid === uuid) : undefined;
  // Carry the collector's full-card total even when the visible rows are
  // hidden for an observer, so a positive count never degrades to zero.
  const total = uuid ? (gpu?.jobs_total ?? (jobs ? jobs.length : null)) : (jobs ? jobs.length : null);
  const sampledAt = latest?.jobs_sampled_at ?? reading?.sampled_at ?? null;
  return { jobs, total, issue, sampledAt, gpuName: gpu?.name ?? '' };
}

function stamp(timestamp: number | null): string {
  if (timestamp == null) return '未知时间';
  return new Date(timestamp).toLocaleTimeString('zh-CN', { hour12: false });
}

export function GpuProcessPanel(props: {
  host: string;
  uuid?: string;
  points: LiveSample[];
  now: number;
  privacy?: boolean;
  compact?: boolean;
  onInspect?(host: string, containerRef: string, containerName?: string): void;
}): React.JSX.Element {
  const { privacy, onInspect } = props;
  const view = processView(props.points, props.now, props.uuid);
  const rows = view.jobs ? [...view.jobs].sort((left, right) => (right.used_mb ?? 0) - (left.used_mb ?? 0)) : null;
  const title = props.uuid ? '进程' : '主机进程';
  const countLabel = view.total != null ? ` · ${view.total} 个` : '';
  const showEmptyRows = rows != null && rows.length === 0 && !!view.total && view.total > 0;

  function bindable(job: LiveJob): boolean {
    return !privacy && !!onInspect && job.container_state === 'docker' && !!job.container_ref
      && (!job.owner || job.owner.source === 'unclaimed' || job.owner.source === 'unknown' || job.owner.source === 'conflict');
  }

  function inspect(job: LiveJob): void {
    if (bindable(job) && job.container_ref) onInspect!(props.host, job.container_ref, job.container_name ?? undefined);
  }

  return (
    <section className={`gpu-process${props.compact ? ' is-compact' : ''}`} aria-label={`${props.host} ${title}${countLabel}`}>
      <header className="gpu-process-head">
        <b>{title}{countLabel}</b>
        {view.issue
          ? <span className="gpu-process-issue">{view.issue}
              {view.sampledAt != null ? ` · 采样于 ${stamp(view.sampledAt)}` : ''}</span>
          : view.sampledAt != null
            ? <span className="gpu-process-time" title={privacy ? undefined : `作业采样于 ${stamp(view.sampledAt)}`}>{ageLabel(view.sampledAt, props.now)}</span>
            : null}
      </header>

      {rows == null ? (
        view.issue
          ? <p className="gpu-process-empty">作业归属暂不可用，无法确认空闲。</p>
          : view.total != null && view.total > 0
            ? <p className="gpu-process-empty">共 {view.total} 个进程，当前无可见明细</p>
            : <p className="gpu-process-empty">等待作业归属更新…</p>
      ) : showEmptyRows ? (
        <p className="gpu-process-empty">共 {view.total} 个进程，当前无可见明细</p>
      ) : rows.length === 0 ? (
        <p className="gpu-process-empty">未观测到 GPU 作业</p>
      ) : (
        <div className="gpu-process-scroll">
          <table className="gpu-process-table">
            <thead>
              <tr>
                <th>使用人</th>
                {!privacy && <th>系统账号</th>}
                {!privacy && <th>容器</th>}
                {!privacy && <th>PID</th>}
                <th>显存</th>
                <th>峰值</th>
                <th>运行时长</th>
                {!privacy && <th>依据</th>}
              </tr>
            </thead>
            <tbody>
              {rows.map((job) => {
                const canBind = bindable(job);
                const rowLabel = privacy ? '匿名进程' : `${ownerLabel(job)} · PID ${job.pid} · ${gib(job.used_mb)}`;
                return (
                  <tr key={`${job.pid}-${job.uuid}`}
                    className={canBind ? 'row-clickable' : undefined}
                    title={privacy ? undefined : `${containerLabel(job)} · ${basisLabel(job)}`}
                    aria-label={rowLabel}
                    onClick={canBind ? () => inspect(job) : undefined}>
                    <td>
                      <span className="gpu-process-owner">{privacy ? '匿名' : ownerLabel(job)}</span>
                      {!privacy && job.process_name ? <span className="gpu-process-name">{job.process_name}</span> : null}
                      {!privacy && job.owner?.account && job.owner.account !== job.user
                        ? <span className="gpu-process-name">绑定账号 {job.owner.account}</span> : null}
                    </td>
                    {!privacy && <td className="cell-muted">{job.user || '—'}</td>}
                    {!privacy && <td className="cell-muted">{containerLabel(job)}</td>}
                    {!privacy && <td className="cell-muted">{job.pid}</td>}
                    <td>{gib(job.used_mb)}</td>
                    <td className="cell-muted">{gib(job.peak_mb)}</td>
                    <td>{runtimeLabel(job.runtime_s)}</td>
                    {!privacy && <td>
                      <span className={`gpu-process-basis is-${job.owner?.source ?? 'unknown'}`}>{basisLabel(job)}</span>
                      {canBind ? <button type="button" className="gpu-process-bind"
                        aria-label={`绑定容器 ${containerLabel(job)}`}
                        onClick={event => { event.stopPropagation(); inspect(job); }}>
                        绑定 <ArrowUpRight size={12} />
                      </button> : null}
                    </td>}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
