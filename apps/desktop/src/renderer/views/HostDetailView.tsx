/**
 * Host detail: diagnostics, live metrics, GPUs, disks, accounts, sessions,
 * processes, collection health and the host's open alerts.
 *
 * Everything comes from `GET /api/host/{name}`; the payload is already scoped
 * by the server, so a member only ever receives hosts linked to their account.
 *
 * Rendered inside a slide-over drawer by the shell: this view fills the
 * available height, keeps a sticky heading with a close button, and organises
 * the dense payload into a summary strip plus grouped tabs. All styling is
 * scoped under `.ll-host-*` (see `host-detail.css`).
 */
import { useState } from 'react';
import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import {
  Activity,
  AlertTriangle,
  BellRing,
  CheckCircle2,
  Cpu,
  Download,
  Gauge,
  HardDrive,
  HeartPulse,
  Info,
  LayoutDashboard,
  MemoryStick,
  RefreshCw,
  Thermometer,
  Terminal,
  Users,
  X,
} from 'lucide-react';
import type { HostDetail, HostMetrics, StageTimingRow } from '../api-types';
import { formatBytes, formatNumber, formatPercent, formatTime, postJson } from '../bridge';
import { alertStatusLabel, hostPath, severityLabel, severityTone } from '../nav';
import { usePolled } from '../usePoll';

/** Parses a `"38%"`-style value into a number, or null. */
export function percentValue(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const match = value.match(/-?\d+(\.\d+)?/);
  if (!match) return null;
  const parsed = Number(match[0]);
  return Number.isFinite(parsed) ? parsed : null;
}

/** MB → human string (the API reports memory in megabytes). */
function mb(value: unknown): string {
  if (value == null || value === '') return '—';
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return '—';
  return formatBytes(parsed * 1024 * 1024);
}

/** Bytes-per-second → human string. */
function rate(value: unknown): string {
  if (value == null || value === '') return '—';
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return '—';
  return `${formatBytes(parsed)}/s`;
}

type TabId = 'overview' | 'processes' | 'accounts' | 'sessions' | 'health' | 'alerts';

export function HostDetailView(props: {
  name: string;
  canManage: boolean;
  onBack(): void;
}): React.JSX.Element {
  const { data, error, loading, reload } = usePolled<HostDetail>(hostPath(props.name), 30_000);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [processTab, setProcessTab] = useState<'cpu' | 'memory'>('cpu');
  const [activeTab, setActiveTab] = useState<TabId>('overview');

  async function collectNow(): Promise<void> {
    setBusy(true);
    try {
      await postJson(`/api/settings/hosts/${encodeURIComponent(props.name)}/collect`);
      setNotice('已提交采集，稍后刷新查看结果');
      reload();
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : '提交采集失败');
    } finally {
      setBusy(false);
    }
  }

  if (loading && data === null) {
    return (
      <div className="ll-host">
        <header className="ll-host-head">
          <div className="ll-host-head-main">
            <button type="button" className="ll-host-close" aria-label="关闭" onClick={props.onBack}>
              <X />
            </button>
            <div className="ll-host-title">
              <div className="ll-host-name-row">
                <h1>{props.name}</h1>
              </div>
              <p className="ll-host-sub">正在读取主机详情…</p>
            </div>
          </div>
        </header>
        <div className="ll-host-body">
          <div className="ll-host-loading">
            <span className="ll-host-spinner" aria-hidden="true" />
            <span>正在读取主机详情…</span>
          </div>
        </div>
      </div>
    );
  }

  if (data === null) {
    return (
      <div className="ll-host">
        <header className="ll-host-head">
          <div className="ll-host-head-main">
            <button type="button" className="ll-host-close" aria-label="关闭" onClick={props.onBack}>
              <X />
            </button>
            <div className="ll-host-title">
              <div className="ll-host-name-row">
                <h1>{props.name}</h1>
              </div>
              <p className="ll-host-sub">无法读取主机详情</p>
            </div>
          </div>
        </header>
        <div className="ll-host-body">
          <div className="ll-host-error" role="alert">
            <span className="ll-host-error-text">
              <AlertTriangle aria-hidden="true" />
              {error ?? '主机不存在或无权查看'}
            </span>
            <button type="button" className="ll-host-btn" onClick={reload}>
              <RefreshCw />
              重试
            </button>
          </div>
        </div>
      </div>
    );
  }

  const metrics = data.metrics ?? {};
  const memory = metrics.memory ?? {};
  const load = metrics.load_average ?? {};
  const gpus = metrics.gpu_summary ?? [];
  const gpuProcesses = metrics.gpu_processes ?? [];
  const mounts = metrics.disk_usage ?? [];
  const sessions = metrics.logged_in_users ?? [];
  const processes = processTab === 'cpu' ? metrics.top_cpu_processes ?? [] : metrics.top_memory_processes ?? [];
  const diagnostics = data.diagnostics ?? [];
  const summary = data.diagnostics_summary ?? {};
  const memoryPct = memoryPercent(memory);
  const tempC = metrics.hottest_temperature_c;

  const tabs: { id: TabId; label: string; icon: LucideIcon; count: number | null }[] = [
    { id: 'overview', label: '概览', icon: LayoutDashboard, count: null },
    { id: 'processes', label: '进程', icon: Activity, count: metrics.total_processes ?? null },
    { id: 'accounts', label: '账号', icon: Users, count: data.users.length },
    { id: 'sessions', label: '会话', icon: Terminal, count: sessions.length },
    { id: 'health', label: '健康', icon: HeartPulse, count: data.checks.length },
    { id: 'alerts', label: '告警', icon: BellRing, count: data.alerts.length },
  ];

  return (
    <div className="ll-host">
      <header className="ll-host-head">
        <div className="ll-host-head-main">
          <button type="button" className="ll-host-close" aria-label="关闭" onClick={props.onBack}>
            <X />
          </button>
          <div className="ll-host-title">
            <div className="ll-host-name-row">
              <h1>{data.name}</h1>
              <span className={`ll-host-badge ${data.success ? 'll-host-badge-ok' : 'll-host-badge-danger'}`}>
                {data.success ? '采集正常' : '采集失败'}
              </span>
            </div>
            <p className="ll-host-sub">
              {[data.host, data.group, data.owner, data.location]
                .filter((part): part is string => Boolean(part))
                .join(' · ') || '—'}
              {(data.tags ?? []).length > 0 ? ` ｜ ${(data.tags ?? []).join('、')}` : ''}
              {` ｜ 最后采集 ${formatTime(data.collected_at)}`}
            </p>
          </div>
        </div>
        <div className="ll-host-actions">
          {props.canManage ? (
            <button type="button" className="ll-host-btn ll-host-btn-primary" disabled={busy} onClick={() => void collectNow()}>
              <Download />
              {busy ? '提交中…' : '立即采集'}
            </button>
          ) : null}
          <button type="button" className="ll-host-btn" onClick={reload}>
            <RefreshCw />
            刷新
          </button>
        </div>
      </header>

      <div className="ll-host-body">
        {notice ? (
          <div className="ll-host-notice" role="status">
            <Info aria-hidden="true" />
            <span>{notice}</span>
          </div>
        ) : null}

        {error ? (
          <div className="ll-host-error" role="alert">
            <span className="ll-host-error-text">
              <AlertTriangle aria-hidden="true" />
              {error}
            </span>
            <button type="button" className="ll-host-btn" onClick={reload}>
              <RefreshCw />
              重试
            </button>
          </div>
        ) : null}

        <div className="ll-host-summary">
          <MetricTile
            icon={Cpu}
            label="CPU 使用率"
            value={formatPercent(metrics.cpu_usage_percent)}
            tone={toneFor(metrics.cpu_usage_percent)}
          />
          <MetricTile
            icon={MemoryStick}
            label="内存占用"
            value={formatPercent(memoryPct)}
            foot={`${mb(memory.used_mb)} / ${mb(memory.total_mb)}`}
            tone={toneFor(memoryPct)}
          />
          <MetricTile
            icon={Gauge}
            label="1 分钟负载"
            value={formatNumber(load.load_1, 2)}
            foot={`5 分钟 ${formatNumber(load.load_5, 2)} · 15 分钟 ${formatNumber(load.load_15, 2)}`}
          />
          <MetricTile
            icon={Thermometer}
            label="最高温度"
            value={tempC === null || tempC === undefined ? '—' : `${formatNumber(tempC, 0)} °C`}
            foot={`网络 ↓ ${rate(data.network?.rx_bytes_per_second)} ↑ ${rate(data.network?.tx_bytes_per_second)}`}
            tone={
              tempC !== null && tempC !== undefined && tempC >= 85
                ? 'danger'
                : tempC !== null && tempC !== undefined && tempC >= 75
                  ? 'warn'
                  : 'default'
            }
          />
        </div>

        <nav className="ll-host-tabs" aria-label="主机详情分区">
          {tabs.map((tab) => {
            const Icon = tab.icon;
            return (
              <button
                key={tab.id}
                type="button"
                className={`ll-host-tab${activeTab === tab.id ? ' is-active' : ''}`}
                aria-current={activeTab === tab.id ? 'page' : undefined}
                onClick={() => setActiveTab(tab.id)}
              >
                <Icon />
                {tab.label}
                {tab.count !== null ? <span className="ll-host-tab-count">{tab.count}</span> : null}
              </button>
            );
          })}
        </nav>

        {activeTab === 'overview' ? (
          <>
            {diagnostics.length > 0 ? (
              <Panel title="诊断" icon={HeartPulse} hint={`需关注 ${summary.attention ?? 0} 项`}>
                <div className="ll-host-panel-pad">
                  <ul className="ll-host-diag-list">
                    {diagnostics.map((item) => (
                      <li key={item.key} className={`ll-host-diag ll-host-diag-${item.level}`}>
                        <span className="ll-host-diag-icon" aria-hidden="true">
                          {item.level === 'crit' ? <AlertTriangle /> : item.level === 'warn' ? <AlertTriangle /> : <CheckCircle2 />}
                        </span>
                        <div className="ll-host-diag-body">
                          <strong>{item.title}</strong>
                          <p className="ll-host-diag-detail" title={item.detail}>{item.detail}</p>
                          {item.hint ? <p className="ll-host-diag-hint">{item.hint}</p> : null}
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              </Panel>
            ) : null}

            {gpus.length > 0 ? (
              <Panel title="GPU" icon={Cpu} hint={`${gpus.length} 张`}>
                <div className="ll-host-scroll">
                  <table className="ll-host-table">
                    <thead>
                      <tr><th>#</th><th>型号</th><th>利用率</th><th>显存</th><th>温度</th></tr>
                    </thead>
                    <tbody>
                      {gpus.map((gpu) => (
                        <tr key={String(gpu.index)}>
                          <td className="ll-host-td-muted">{gpu.index ?? '—'}</td>
                          <td className="ll-host-td-strong">{gpu.name ?? '未采集'}</td>
                          <td><Meter value={gpu.utilization_percent ?? null} /></td>
                          <td className="ll-host-td-muted">
                            {mb(gpu.memory_used_mb)} / {mb(gpu.memory_total_mb)}
                            {gpu.memory_total_mb ? ` · ${gpuPercent(gpu.memory_used_mb, gpu.memory_total_mb)}` : ''}
                          </td>
                          <td className="ll-host-td-muted">
                            {gpu.temperature_c === null || gpu.temperature_c === undefined ? '—' : `${formatNumber(gpu.temperature_c, 0)} °C`}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {gpuProcesses.length > 0 ? (
                  <>
                    <div className="ll-host-subhead">GPU 进程</div>
                    <div className="ll-host-scroll">
                      <table className="ll-host-table">
                        <thead>
                          <tr><th>GPU</th><th>PID</th><th>用户</th><th>显存</th><th>命令</th></tr>
                        </thead>
                        <tbody>
                          {gpuProcesses.map((item, index) => (
                            <tr key={`${item.pid ?? index}`}>
                              <td className="ll-host-td-muted">{item.index ?? '—'}</td>
                              <td className="ll-host-td-muted">{item.pid ?? '—'}</td>
                              <td className="ll-host-td-muted">{item.username ?? '—'}</td>
                              <td className="ll-host-td-muted">{mb(item.memory_used_mb)}</td>
                              <td className="ll-host-td-strong ll-host-td-command" title={item.command ?? ''}>{item.command ?? '—'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </>
                ) : null}
              </Panel>
            ) : null}

            <Panel title="磁盘" icon={HardDrive} hint={`${mounts.length} 个挂载点`}>
              {mounts.length === 0 ? (
                <EmptyState icon={HardDrive} text="没有磁盘数据" />
              ) : (
                <div className="ll-host-scroll">
                  <table className="ll-host-table">
                    <thead>
                      <tr><th>挂载点</th><th>设备</th><th>使用率</th><th>已用 / 总量</th></tr>
                    </thead>
                    <tbody>
                      {mounts.map((mount) => (
                        <tr key={mount.mountpoint ?? mount.filesystem}>
                          <td className="ll-host-td-strong">{mount.mountpoint ?? '—'}</td>
                          <td className="ll-host-td-muted">{mount.filesystem ?? '—'}</td>
                          <td><Meter value={percentValue(mount.percent)} /></td>
                          <td className="ll-host-td-muted">{mount.used ?? '—'} / {mount.size ?? '—'}（可用 {mount.available ?? '—'}）</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Panel>
          </>
        ) : null}

        {activeTab === 'processes' ? (
          <Panel
            title="进程 TOP"
            icon={Activity}
            hint={`进程总数 ${formatNumber(metrics.total_processes)}`}
            action={
              <div className="ll-host-seg" role="tablist" aria-label="进程排序">
                <button type="button" role="tab" aria-selected={processTab === 'cpu'} className={processTab === 'cpu' ? 'is-active' : ''} onClick={() => setProcessTab('cpu')}>CPU</button>
                <button type="button" role="tab" aria-selected={processTab === 'memory'} className={processTab === 'memory' ? 'is-active' : ''} onClick={() => setProcessTab('memory')}>内存</button>
              </div>
            }
          >
            <div className="ll-host-scroll">
              <table className="ll-host-table">
                <thead>
                  <tr><th>用户</th><th>PID</th><th>CPU</th><th>内存</th><th>运行时长</th><th>命令</th></tr>
                </thead>
                <tbody>
                  {processes.length === 0 ? (
                    <tr><td className="ll-host-empty-cell" colSpan={6}>没有进程数据</td></tr>
                  ) : (
                    processes.map((row, index) => (
                      <tr key={`${row.pid ?? index}`}>
                        <td className="ll-host-td-muted">{row.username ?? '—'}</td>
                        <td className="ll-host-td-muted">{row.pid ?? '—'}</td>
                        <td className="ll-host-td-muted">{formatPercent(row.cpu_percent)}</td>
                        <td className="ll-host-td-muted">{formatPercent(row.mem_percent)}</td>
                        <td className="ll-host-td-muted">{row.elapsed ?? '—'}</td>
                        <td className="ll-host-td-strong ll-host-td-command" title={row.command ?? ''}>{row.command ?? '—'}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </Panel>
        ) : null}

        {activeTab === 'accounts' ? (
          <Panel title="账号" icon={Users} hint={`${data.users.length} 个`}>
            {data.users.length === 0 ? (
              <EmptyState icon={Users} text="没有账号数据" />
            ) : (
              <div className="ll-host-scroll">
                <table className="ll-host-table">
                  <thead>
                    <tr><th>用户</th><th>状态</th><th>家目录</th><th>/data</th><th>GPU</th><th>问题</th></tr>
                  </thead>
                  <tbody>
                    {data.users.map((user) => (
                      <tr key={user.username}>
                        <td>
                          <span className="ll-host-td-strong">{user.username}</span>
                          <span className="ll-host-cell-sub">
                            {[user.uid !== null && user.uid !== undefined ? `uid ${user.uid}` : null, user.primary_group].filter((part) => Boolean(part)).join(' · ')}
                          </span>
                        </td>
                        <td><Pill text={user.state === 'missing' ? '缺失' : '存在'} tone={user.state === 'missing' ? 'danger' : 'ok'} /></td>
                        <td className="ll-host-td-muted">{user.home_exists ? formatBytes(user.home_size_bytes) : '不存在'}</td>
                        <td className="ll-host-td-muted">{user.data_exists ? formatBytes(user.data_size_bytes) : '—'}</td>
                        <td className="ll-host-td-muted">
                          {user.gpu_memory_mb ? `${formatNumber(user.gpu_memory_mb)} MB` : '—'}
                          {user.gpu_process_count ? ` · ${user.gpu_process_count} 进程` : ''}
                        </td>
                        <td className="ll-host-td-muted">{(user.issues ?? []).join('；') || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
        ) : null}

        {activeTab === 'sessions' ? (
          <Panel title="登录会话" icon={Terminal} hint={`${sessions.length} 个`}>
            {sessions.length === 0 ? (
              <EmptyState icon={Terminal} text="当前没有登录会话" />
            ) : (
              <div className="ll-host-scroll">
                <table className="ll-host-table">
                  <thead>
                    <tr><th>用户</th><th>终端</th><th>来源</th><th>登录时间</th></tr>
                  </thead>
                  <tbody>
                    {sessions.map((session, index) => (
                      <tr key={`${session.username}-${session.terminal}-${index}`}>
                        <td className="ll-host-td-strong">{session.username ?? '—'}</td>
                        <td className="ll-host-td-muted">{session.terminal ?? '—'}</td>
                        <td className="ll-host-td-muted">{session.remote_host ?? '本地'}</td>
                        <td className="ll-host-td-muted">{session.login_at ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
        ) : null}

        {activeTab === 'health' ? (
          <>
            <Panel
              title="采集健康"
              icon={HeartPulse}
              hint={`样本 ${data.collection_uptime?.samples ?? 0} / 期望 ${data.collection_uptime?.expected ?? 0}`}
            >
              {data.stage_timings && data.stage_timings.length > 0 ? (
                <div className="ll-host-scroll">
                  <table className="ll-host-table">
                    <thead>
                      <tr><th>阶段</th><th>耗时</th><th>结果</th></tr>
                    </thead>
                    <tbody>
                      {(data.stage_timings as StageTimingRow[]).map((stage) => (
                        <tr key={stage.stage}>
                          <td className="ll-host-td-strong">{stage.stage}</td>
                          <td className="ll-host-td-muted">{formatNumber(stage.ms)} ms</td>
                          <td>
                            <Pill text={stage.ok === false ? '失败' : '成功'} tone={stage.ok === false ? 'danger' : 'ok'} />
                            {stage.error ? <span className="ll-host-cell-sub">{stage.error}</span> : null}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <EmptyState icon={HeartPulse} text="没有阶段耗时数据" />
              )}
            </Panel>

            <Panel title="检查项" icon={CheckCircle2} hint={`${data.checks.length} 项`}>
              {data.checks.length === 0 ? (
                <EmptyState icon={CheckCircle2} text="没有检查项" />
              ) : (
                <div className="ll-host-scroll">
                  <table className="ll-host-table">
                    <thead>
                      <tr><th>检查</th><th>状态</th><th>延迟</th><th>时间</th></tr>
                    </thead>
                    <tbody>
                      {data.checks.map((check, index) => (
                        <tr key={`${check.check_name ?? index}`}>
                          <td className="ll-host-td-strong">{check.check_name ?? check.check_type ?? '—'}</td>
                          <td>
                            <Pill
                              text={check.status === 'ok' ? '正常' : check.status === 'fail' ? '失败' : check.status}
                              tone={check.status === 'ok' ? 'ok' : check.status === 'fail' ? 'danger' : 'muted'}
                            />
                          </td>
                          <td className="ll-host-td-muted">{check.latency_ms === null || check.latency_ms === undefined ? '—' : `${formatNumber(check.latency_ms)} ms`}</td>
                          <td className="ll-host-td-muted">{formatTime(check.checked_at)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Panel>
          </>
        ) : null}

        {activeTab === 'alerts' ? (
          <Panel title="告警" icon={BellRing} hint={`${data.alerts.length} 条`}>
            {data.alerts.length === 0 ? (
              <EmptyState icon={BellRing} text="该主机没有关联告警" />
            ) : (
              <div className="ll-host-scroll">
                <table className="ll-host-table">
                  <thead>
                    <tr><th>级别</th><th>告警</th><th>状态</th><th>创建时间</th></tr>
                  </thead>
                  <tbody>
                    {data.alerts.map((alert) => (
                      <tr key={alert.id}>
                        <td><Pill text={severityLabel(alert.severity)} tone={severityTone(alert.severity)} /></td>
                        <td className="ll-host-td-strong" title={alert.title}>{alert.title}</td>
                        <td className="ll-host-td-muted">{alertStatusLabel(alert.status)}</td>
                        <td className="ll-host-td-muted">{formatTime(alert.created_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Panel>
        ) : null}
      </div>
    </div>
  );
}

/** A titled data panel used by each tab. */
function Panel(props: {
  title: string;
  icon: LucideIcon;
  hint?: string;
  action?: ReactNode;
  children: ReactNode;
}): React.JSX.Element {
  const Icon = props.icon;
  return (
    <section className="ll-host-panel">
      <div className="ll-host-panel-head">
        <h2>
          <Icon />
          {props.title}
        </h2>
        <div className="ll-host-panel-head-right">
          {props.action}
          {props.hint ? <span className="ll-host-panel-hint">{props.hint}</span> : null}
        </div>
      </div>
      {props.children}
    </section>
  );
}

/** One big number in the summary strip. */
function MetricTile(props: {
  icon: LucideIcon;
  label: string;
  value: string;
  foot?: string;
  tone?: 'default' | 'warn' | 'danger';
}): React.JSX.Element {
  const Icon = props.icon;
  const tone = props.tone ?? 'default';
  return (
    <div className={`ll-host-metric${tone !== 'default' ? ` is-${tone}` : ''}`}>
      <div className="ll-host-metric-head">
        <Icon />
        {props.label}
      </div>
      <div className="ll-host-metric-value">{props.value}</div>
      {props.foot ? <div className="ll-host-metric-foot" title={props.foot}>{props.foot}</div> : null}
    </div>
  );
}

/** A thin percentage bar. */
function Meter(props: { value: number | null }): React.JSX.Element {
  const value = props.value;
  const width = Number.isFinite(value) ? Math.max(0, Math.min(100, Number(value))) : 0;
  const tone = !Number.isFinite(value) ? 'muted' : width >= 90 ? 'danger' : width >= 75 ? 'warn' : 'ok';
  return (
    <div className="ll-host-meter">
      <div className="ll-host-meter-track">
        <div className={`ll-host-meter-fill ll-host-meter-${tone}`} style={{ width: `${width}%` }} />
      </div>
      <span className="ll-host-meter-text">{Number.isFinite(value) ? `${width.toFixed(0)}%` : '—'}</span>
    </div>
  );
}

/** A compact status pill. */
function Pill(props: { text: string; tone?: 'ok' | 'warn' | 'danger' | 'muted' }): React.JSX.Element {
  return <span className={`ll-host-pill ll-host-pill-${props.tone ?? 'muted'}`}>{props.text}</span>;
}

/** Centred empty-state block. */
function EmptyState(props: { icon: LucideIcon; text: string }): React.JSX.Element {
  const Icon = props.icon;
  return (
    <div className="ll-host-empty">
      <Icon aria-hidden="true" />
      <span>{props.text}</span>
    </div>
  );
}

/** Memory used percentage from the `{used_mb,total_mb}` pair. */
function memoryPercent(memory: NonNullable<HostMetrics['memory']>): number | null {
  if (memory.used_mb == null) return null;
  const used = Number(memory.used_mb);
  const total = Number(memory.total_mb);
  if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0) return null;
  return (used / total) * 100;
}

/** GPU memory percentage as a display string. */
function gpuPercent(used: unknown, total: unknown): string {
  if (used == null) return '—';
  const usedValue = Number(used);
  const totalValue = Number(total);
  if (!Number.isFinite(usedValue) || !Number.isFinite(totalValue) || totalValue <= 0) return '—';
  return formatPercent((usedValue / totalValue) * 100);
}

/** Tones a percentage: warn at 75%, danger at 90%. */
function toneFor(value: unknown): 'default' | 'warn' | 'danger' {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return 'default';
  if (parsed >= 90) return 'danger';
  if (parsed >= 75) return 'warn';
  return 'default';
}
