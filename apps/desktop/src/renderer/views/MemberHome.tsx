/** Member home: only this member's accounts, usage and account issues. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Cpu, HardDrive, RefreshCw, Server } from 'lucide-react';
import { ExportButton } from './ExportButton';
import { formatBytes, formatNumber, formatPercent, formatTime } from '../bridge';
import { loadPreference, savePreference } from '../preferences';
import { LaunchProgress } from './LoginView';
import { ErrorBanner } from '../components';
import { usePolled } from '../usePoll';
import { useTelemetry } from '../telemetry';
import type { ReservationData } from '../api-types';
import type { MemberNotice } from '../../shared/member-notices';
import { blocked, ReservationWatch } from './reservation-plan';
import { deviceKey } from './ReservationCalendar';
import { Reservations } from './Reservations';
import { gib, SampleStatus } from './LiveGpuPanel';
import { ageLabel, freeMemory, liveFrame } from './live-data';
import { classifyCard, eligibleCards, JobWatch, jobsIssue, quietHours, ResourceWatch } from './resource-watch';
import {
  DashBadge,
  DashEmpty,
  DashPanel,
  DashRow,
  DashSection,
  DashStat,
  type DashTone,
} from './DashboardParts';

interface MemberAccount {
  state: string;
  issues: string[];
  home_size_bytes: number | null;
  data_size_bytes: number | null;
  username?: string;
  gpu_memory_mb?: number | null;
  gpu_process_count?: number | null;
  usage_delta_bytes?: number | null;
  usage_delta_days?: number | null;
  usage_stale?: boolean;
  usage_readable?: boolean;
}

interface MemberHost {
  name: string;
  address: string | null;
  status: string;
  last_scan_at: string | null;
  last_error: string | null;
  account: MemberAccount;
  silenced?: boolean;
  recent_jobs?: Array<{ pid: number; first_seen: number; last_seen: number; ended: number | null; peak_mb: number | null }>;
}

interface MySummaryPayload {
  reservations?: ReservationData;
  mode: string;
  member: string;
  member_id: number | null;
  hosts: MemberHost[];
  summary: {
    hosts: number;
    present: number;
    missing: number;
    issues: number;
    host_errors: number;
    home_bytes: number;
    data_bytes: number;
  };
}

const STATE_LABEL: Record<string, string> = {
  present: '正常',
  missing: '缺失',
  error: '异常',
};

/** Account state → dashboard tone. */
function stateTone(state: string, issues: string[]): DashTone {
  if (state === 'present' && issues.length === 0) return 'ok';
  if (state === 'missing') return 'danger';
  if (state === 'present') return 'warn';
  return 'muted';
}

function storageTrend(account: MemberAccount) {
  if (account.usage_readable === false) return '存储不可读';
  if (account.usage_stale) return '存储数据已过期';
  const delta = account.usage_delta_bytes;
  if (delta == null || !account.usage_delta_days) return '等待存储基线';
  return `近 ${account.usage_delta_days} 天 ${delta >= 0 ? '+' : '−'}${formatBytes(Math.abs(delta))}`;
}

interface MemberOptions {
  hidden?: boolean;
  onNotice?(kind: MemberNotice, host: string): void;
  onOpenHost?(name: string): void;
  onOpenProfile?(): void;
}

const WATCH_PREF_KEY = 'gpu-watch-rules-v1';

interface SavedWatchPrefs {
  minimum?: string;
  model?: string;
  count?: string;
  mode?: string;
  watchJobs?: boolean;
  quiet?: boolean;
  bookingNotices?: boolean;
}

function loadWatchPrefs(): SavedWatchPrefs {
  try {
    const raw = loadPreference(WATCH_PREF_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as SavedWatchPrefs;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function MemberGpu({ hosts, onOpenHost, onNotice, hidden, failed, reservations, reload, view }: MemberOptions & {
  hosts: MemberHost[]; failed: boolean; reservations?: ReservationData; reload(): void;
  view: 'gpu' | 'booking';
}) {
  const { series, now } = useTelemetry('self');
  const initialPrefs = useMemo(() => loadWatchPrefs(), []);
  const [minimum, setMinimum] = useState(initialPrefs.minimum ?? '');
  const [model, setModel] = useState(initialPrefs.model ?? '');
  const [count, setCount] = useState(initialPrefs.count ?? '1');
  const [mode, setMode] = useState(initialPrefs.mode ?? 'off');
  const [watchJobs, setWatchJobs] = useState(initialPrefs.watchJobs ?? false);
  const [quiet, setQuiet] = useState(initialPrefs.quiet ?? true);
  const [bookingNotices, setBookingNotices] = useState(initialPrefs.bookingNotices ?? true);
  const [bookingWatch] = useState(() => new ReservationWatch());
  const [pickedCard, setPickedCard] = useState<{ key: string; seq: number } | null>(null);
  const bookingRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    savePreference(
      WATCH_PREF_KEY,
      JSON.stringify({ minimum, model, count, mode, watchJobs, quiet, bookingNotices }),
    );
  }, [minimum, model, count, mode, watchJobs, quiet, bookingNotices]);
  const rule = useMemo(() => ({ model, count: Math.max(1, Math.ceil(Number(count))), minimum: Math.max(0, Number(minimum)) }), [model, count, minimum]);
  const scope = JSON.stringify(hosts.filter(host => !host.silenced && host.account.state === 'present' && series[host.name]?.length)
    .map(host => [host.name, host.account.username]).sort());
  const watch = useMemo(() => new ResourceWatch(), [rule, mode, failed, scope]);
  const jobWatch = useMemo(() => new JobWatch(), [watchJobs, failed, scope]);
  const calendar = reservations?.calendar ?? [];
  const unavailableSoon = (host: string, uuid: string) => blocked(calendar,{host,uuid},now,now+30*60000);
  useEffect(() => {
    if (failed || !onNotice) return;
    const muted = quiet && quietHours(new Date().getHours(), 22, 8);
    if (bookingNotices && reservations) {
      for (const notice of bookingWatch.observe(reservations,now,muted)) onNotice(notice.kind,notice.label);
    }
    if (mode === 'off' && !watchJobs) return;
    let notified = false;
    for (const host of hosts) {
      const point = series[host.name]?.at(-1);
      if (!point || host.silenced || host.account.state !== 'present') continue;
      if (watchJobs && jobWatch.observe(point, now) && !muted) onNotice('job', host.name);
      if (mode !== 'off' && !muted && !notified && watch.observe({
        ...point, gpus: point.gpus.filter(gpu => !unavailableSoon(host.name,gpu.uuid)),
      }, now, rule)) {
        onNotice('card', host.name);
        if (mode === 'once') { setMode('off'); notified = true; }
      }
    }
  }, [hosts, series, now, jobWatch, watch, rule, mode, quiet, watchJobs, failed, onNotice, reservations, bookingWatch, bookingNotices]);
  if (hidden || !hosts.length) return null;
  const rows = hosts.map(host => {
    const points = series[host.name] ?? [];
    return { host, points, ...liveFrame(points, now) };
  });
  const resources = rows.flatMap(({ host, points }) => failed || host.silenced || host.account.state !== 'present' ? []
    : eligibleCards(points, now, rule).map(gpu => ({ host, points, gpu })));
  const jobs = rows.flatMap(({ host, reading, fresh, points }) => {
    if (!fresh || !reading?.jobs || jobsIssue(reading, now)) return [];
    return reading.jobs.map(job => ({ host, points, job, reading, gpu: reading.gpus.find(gpu => gpu.uuid === job.uuid) }));
  });
  const unavailable = rows.filter(row => !row.fresh || !row.reading?.jobs || jobsIssue(row.reading, now));
  const history = hosts.flatMap(host => (host.recent_jobs ?? []).map(job => ({ host, job })))
    .sort((left, right) => right.job.last_seen - left.job.last_seen).slice(0, 10);
  const hasSamples = rows.some(row => row.latest);
  const total = jobs.every(({ job }) => job.used_mb != null)
    ? jobs.reduce((sum, { job }) => sum + (job.used_mb ?? 0), 0) : null;
  const jobsSection = (
    <DashSection title="我的 GPU 作业" hint={jobs.length ? `已观测 ${jobs.length} 个进程 · 我的显存 ${gib(total)}` : undefined}>
      <DashPanel>
        {jobs.map(({ host, points, job, gpu, reading }) => <DashRow key={`${host.name}/${job.uuid}/${job.pid}`} icon={Cpu}
          title={`${host.name} · GPU ${gpu?.index ?? '—'}${job.runtime_s != null ? ` · 运行 ${Math.floor(job.runtime_s / 3600)} 小时 ${Math.floor(job.runtime_s / 60) % 60} 分` : ''}`}
          subtitle={`PID ${job.pid} · 我的显存 ${gib(job.used_mb)} · 峰值 ${gib(job.peak_mb)} · 作业更新 ${ageLabel(reading.jobs_sampled_at ?? reading.sampled_at, now)}`}
          meta={<SampleStatus points={points} now={now} />} onClick={onOpenHost && (() => onOpenHost(host.name))} />)}
        {unavailable.map(({ host, points, latest, fresh }) => {
          const account = host.account;
          const fallback = account.gpu_process_count ? `巡检记录 ${account.gpu_process_count} 个进程 · ${gib(account.gpu_memory_mb)}` : '暂无作业归属数据';
          const message = latest && !fresh ? '实时采样中断，当前作业未知，请联系管理员检查采集' : latest ? jobsIssue(latest, now) ?? '等待作业归属更新' : fallback;
          return <DashRow key={host.name} icon={Cpu} tone={latest && !fresh ? 'warn' : 'muted'}
            title={host.name} subtitle={message} meta={<SampleStatus points={points} now={now} />}
            onClick={onOpenHost && (() => onOpenHost(host.name))} />;
        })}
        {!jobs.length && !unavailable.length && <DashEmpty text="暂未观测到你的 GPU 作业" icon={Cpu} tone="muted" />}
      </DashPanel>
      {history.length > 0 && <details className="gpu-recent"><summary>近 30 天作业记录 · 最近 {history.length} 条</summary>
        {history.map(({ host, job }, index) => <DashRow key={index} icon={Cpu} title={`${host.name} · PID ${job.pid} · 峰值 ${gib(job.peak_mb)}`}
          subtitle={`首次 ${formatTime(new Date(job.first_seen).toISOString())} · 末次 ${formatTime(new Date(job.last_seen).toISOString())}`}
          meta={job.ended ? '已停止观测' : '未确认结束'} />)}
      </details>}
    </DashSection>
  );
  const bookingSection = (
    <DashSection title="按需找卡" hint="按剩余显存筛选，已排除维护主机和风险卡。实际使用请遵守调度分配。">
      <DashPanel>
        <div className="gpu-rules">
          <label className="gpu-filter">型号<input placeholder="全部" value={model} onChange={event => setModel(event.target.value)} /></label>
          <label className="gpu-filter">每卡至少<input type="number" min="0" step="any" placeholder="0" aria-label="所需显存（GiB）" value={minimum}
            onChange={event => setMinimum(event.target.value)} />GiB</label>
          <label className="gpu-filter">同机至少<input type="number" min="1" step="1" value={count} onChange={event => setCount(event.target.value)} />张</label>
        </div>
        <div className="gpu-rules">
          <label>空闲候选提醒 <select value={mode} onChange={event => setMode(event.target.value)}>
            <option value="off">关闭</option><option value="once">仅一次</option><option value="repeat">每次重新满足</option>
          </select></label>
          <label><input type="checkbox" checked={watchJobs} onChange={event => setWatchJobs(event.target.checked)} /> 作业消失提醒</label>
          {reservations && <label><input type="checkbox" checked={bookingNotices} onChange={event => setBookingNotices(event.target.checked)} /> 递补、到期和冲突提醒</label>}
          <label><input type="checkbox" checked={quiet} onChange={event => setQuiet(event.target.checked)} /> 22:00–08:00 免打扰</label>
          <small>已自动保存偏好 · 连续 3 分钟无计算作业、利用率 ≤ 5%、显存占用 &lt; 10% 才提醒</small>
          {reservations?.calendar && <small>空闲提醒排除未来 30 分钟内有预约或维护的卡。预约结束前 30 分钟和 10 分钟提醒。</small>}
        </div>
      </DashPanel>
      <DashPanel>
        {resources.map(({ host, points, gpu }) => {
          const canBook = Boolean(reservations && points.at(-1)?.quality === 'ok' && gpu.uuid);
          return <DashRow key={`${host.name}/${gpu.uuid}`} icon={Cpu}
            title={`${host.name} · GPU ${gpu.index} · 剩余 ${gib(freeMemory(gpu))}`}
            subtitle={`${gpu.name} · ${unavailableSoon(host.name,gpu.uuid) ? '30 分钟内有预约或维护' : classifyCard(points, gpu, now)} · 利用率 ${formatPercent(gpu.util)} · 总显存 ${gib(gpu.total_mb)}`}
            meta={<SampleStatus points={points} now={now} />}
            trailing={canBook ? (
              <button
                type="button"
                className="btn-secondary quick-book-btn"
                onClick={() => {
                  setPickedCard((prev) => ({ key: deviceKey({ host: host.name, uuid: gpu.uuid }), seq: (prev?.seq ?? 0) + 1 }));
                  bookingRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                }}
              >
                一键预约
              </button>
            ) : undefined}
            onClick={onOpenHost && (() => onOpenHost(host.name))} />;
        })}
        {!resources.length && <DashEmpty icon={Cpu} tone="muted" text={hasSamples
          ? '没有满足条件的 GPU。已排除过期和缺测的读数。' : '当前仅有巡检快照，无法判断实时剩余显存。'} />}
      </DashPanel>
      {reservations && <div ref={bookingRef}><Reservations data={reservations} reload={reload} now={now} required={rule.count} pickedCard={pickedCard} cards={resources
        .filter(({ points, gpu }) => points.at(-1)?.quality === 'ok' && gpu.uuid)
        .map(({ host, gpu, points }) => {
          const state = classifyCard(points,gpu,now);
          return { host: host.name, uuid: gpu.uuid, gpu_index: gpu.index, idle: state === '空闲候选',
            label: `${host.name} · GPU ${gpu.index} · ${unavailableSoon(host.name,gpu.uuid) ? '近期有安排' : state}` };
        }).sort((a,b)=>Number(b.idle)-Number(a.idle))} /></div>}
    </DashSection>
  );
  return view === 'gpu' ? <>{jobsSection}</> : <>{bookingSection}</>;
}

export function MemberHome(props: MemberOptions & {
  identity: { username: string };
  initialTab?: 'overview' | 'gpu' | 'booking';
}): React.JSX.Element {
  const { data, error, loading, reload } = usePolled<MySummaryPayload>('/api/my/summary?jobs=1');
  const [tab, setTab] = useState<'overview' | 'gpu' | 'booking'>(props.initialTab ?? 'overview');
  const hosts = data?.hosts ?? [];
  const summary = data?.summary;

  const openHost = (name: string): void => props.onOpenHost?.(name);
  const reminders = hosts.filter(
    (host) => host.account.state !== 'present' || (host.account.issues ?? []).length > 0,
  );
  const totalBytes = (summary?.home_bytes ?? 0) + (summary?.data_bytes ?? 0);

  if (!data) return props.hidden ? <></> : error
    ? <ErrorBanner message={error} onRetry={reload} />
    : <div className="ll-content"><LaunchProgress message="正在同步工作台…" /></div>;

  return (
    <div className="ll-dash" style={props.hidden ? { display: 'none' } : undefined}>
      <header className="ll-dash-head">
        <div>
          <h1>{data?.member ? `${data.member}的服务器` : '我的服务器'}</h1>
          <p className="ll-dash-sub">GPU 数据按采样更新 · 账号与存储每 30 秒刷新</p>
        </div>
        <div className="ll-dash-actions">
          <ExportButton kind="mine" label="导出 CSV" />
          <button type="button" className="ll-dash-btn primary" onClick={reload}>
            <RefreshCw size={15} strokeWidth={2} />
            刷新
          </button>
        </div>
      </header>

      {error ? <ErrorBanner message={error} onRetry={reload} /> : null}

      <nav className="tabs member-tabs" role="tablist" aria-label="我的服务器视图">
        {([
          ['overview', '概览'],
          ['gpu', 'GPU 作业'],
          ['booking', 'GPU 预约'],
        ] as const).map(([id, label]) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id}
            className={`tab ${tab === id ? 'is-active' : ''}`} onClick={() => setTab(id)}>{label}</button>
        ))}
      </nav>

      <MemberGpu hosts={hosts} onOpenHost={props.onOpenHost} onNotice={props.onNotice}
        hidden={props.hidden || tab === 'overview'} failed={!!error}
        reservations={data.reservations} reload={reload}
        view={tab === 'booking' ? 'booking' : 'gpu'} />

      {tab !== 'overview' ? null : <>
      <div className="ll-dash-stats">
        <DashStat
          icon={Server}
          label="我的主机"
          value={formatNumber(summary?.hosts)}
          foot={summary ? `正常 ${summary.present} · 缺失 ${summary.missing}` : undefined}
          tone={(summary?.missing ?? 0) > 0 ? 'danger' : 'ok'}
        />
        <DashStat
          icon={AlertTriangle}
          label="账号异常"
          value={formatNumber(summary?.issues)}
          foot={summary ? `采集失败 ${summary.host_errors} 台` : undefined}
          tone={(summary?.issues ?? 0) > 0 ? 'warn' : 'ok'}
        />
        <DashStat
          icon={HardDrive}
          label="存储占用"
          value={formatBytes(summary ? totalBytes : null)}
          foot={summary ? `家目录 ${formatBytes(summary.home_bytes)} · /data ${formatBytes(summary.data_bytes)}` : undefined}
          tone="accent"
        />
      </div>

      <DashSection title="需要关注" hint={!loading && data ? `${reminders.length} 台` : undefined}>
        <DashPanel>
          {reminders.length === 0 ? (
            <DashEmpty text={hosts.length === 0 ? '绑定主机后这里会显示账号异常' : '暂无账号异常'} />
          ) : (
            reminders.map((host) => {
              const issues = host.account.issues ?? [];
              const tone = stateTone(host.account.state, issues);
              const stateLabel = STATE_LABEL[host.account.state] ?? host.account.state ?? '未知';
              return (
                <DashRow
                  key={`rem-${host.name}`}
                  icon={AlertTriangle}
                  tone={tone}
                  title={host.name}
                  subtitle={issues.length > 0 ? issues.join('、') : `账号状态：${stateLabel}`}
                  subtitleError={issues.length > 0}
                  meta={<DashBadge text={stateLabel} tone={tone} />}
                  onClick={props.onOpenHost ? () => openHost(host.name) : undefined}
                />
              );
            })
          )}
        </DashPanel>
      </DashSection>

      <DashSection title="我的主机" hint={`${hosts.length} 台`}>
        <DashPanel>
          {hosts.length === 0 ? (
            <div className="member-bind-guide">
              {data.member_id === null ? (
                <>
                  <DashEmpty text="当前平台账号尚未关联实验室成员档案" tone="muted" icon={Server} />
                  <p>关联实验室成员身份并绑定服务器账号后，即可在这里查看你个人的主机、GPU 作业、预约与存储占用。</p>
                  {props.onOpenProfile ? (
                    <button type="button" className="btn-primary member-bind-cta" onClick={props.onOpenProfile}>
                      前往账号设置 → 关联成员身份
                    </button>
                  ) : null}
                </>
              ) : (
                <>
                  <DashEmpty text="还没有为你的账号绑定主机" tone="muted" icon={Server} />
                  <p>新账号需要先绑定服务器账号，才能查看对应主机的 GPU、存储与告警数据。</p>
                  <p>请前往「账号设置」→「账号绑定」，填写服务器用户名并选择主机提交绑定申请，管理员审批通过后即可生效。</p>
                  {props.onOpenProfile ? (
                    <button type="button" className="btn-primary member-bind-cta" onClick={props.onOpenProfile}>
                      前往账号设置 → 账号绑定
                    </button>
                  ) : null}
                </>
              )}
            </div>
          ) : (
            hosts.map((host) => {
              const issues = host.account.issues ?? [];
              const tone = stateTone(host.account.state, issues);
              const stateLabel = STATE_LABEL[host.account.state] ?? host.account.state ?? '未知';
              return (
                <DashRow
                  key={host.name}
                  icon={Server}
                  tone={tone}
                  title={host.name}
                  subtitle={`${host.silenced ? '维护中 · ' : ''}家目录 ${formatBytes(host.account.home_size_bytes)} · /data ${formatBytes(host.account.data_size_bytes)} · ${storageTrend(host.account)}`}
                  meta={
                    <span className="ll-dash-member-meta">
                      <DashBadge text={stateLabel} tone={tone} />
                      <span className="ll-dash-row-end">{formatTime(host.last_scan_at)}</span>
                    </span>
                  }
                  onClick={props.onOpenHost ? () => openHost(host.name) : undefined}
                />
              );
            })
          )}
        </DashPanel>
      </DashSection>
      </>}
    </div>
  );
}
