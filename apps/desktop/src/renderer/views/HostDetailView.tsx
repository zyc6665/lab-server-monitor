/**
 * Host detail: diagnostics, live metrics, GPUs, disks, accounts, sessions,
 * processes, collection health and the host's open alerts.
 *
 * Everything comes from `GET /api/host/{name}`; the payload is already scoped
 * by the server, so a member only ever receives hosts linked to their account.
 */
import { useState } from 'react';
import type { HostDetail, HostMetrics, StageTimingRow } from '../api-types';
import { fetchJson, formatBytes, formatNumber, formatPercent, formatTime, postJson } from '../bridge';
import { Card, EmptyRow, ErrorBanner, Loading, Meter, Pill, StatCard } from '../components';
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
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return '—';
  return formatBytes(parsed * 1024 * 1024);
}

/** Bytes-per-second → human string. */
function rate(value: unknown): string {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return '—';
  return `${formatBytes(parsed)}/s`;
}

export function HostDetailView(props: {
  name: string;
  canManage: boolean;
  onBack(): void;
}): React.JSX.Element {
  const { data, error, loading, reload } = usePolled<HostDetail>(hostPath(props.name), 30_000);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [processTab, setProcessTab] = useState<'cpu' | 'memory'>('cpu');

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
      <div className="home">
        <div className="home-head">
          <div>
            <button type="button" className="btn-link" onClick={props.onBack}>‹ 返回</button>
            <h1>{props.name}</h1>
          </div>
        </div>
        <Loading text="正在读取主机详情…" />
      </div>
    );
  }

  if (data === null) {
    return (
      <div className="home">
        <div className="home-head">
          <div>
            <button type="button" className="btn-link" onClick={props.onBack}>‹ 返回</button>
            <h1>{props.name}</h1>
          </div>
        </div>
        <ErrorBanner message={error ?? '主机不存在或无权查看'} onRetry={reload} />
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

  return (
    <div className="home">
      <div className="home-head">
        <div>
          <button type="button" className="btn-link" onClick={props.onBack}>‹ 返回</button>
          <h1>
            {data.name}{' '}
            <Pill text={data.success ? '采集正常' : '采集失败'} tone={data.success ? 'ok' : 'danger'} />
          </h1>
          <p className="home-sub">
            {[data.host, data.group, data.owner, data.location].filter((part) => Boolean(part)).join(' · ') || '—'}
            {(data.tags ?? []).length > 0 ? ` ｜ ${(data.tags ?? []).join(', ')}` : ''}
            {` ｜ 最后采集 ${formatTime(data.collected_at)}`}
            {notice ? ` ｜ ${notice}` : ''}
          </p>
        </div>
        <div className="home-head-actions">
          <button type="button" className="btn-primary" disabled={busy} onClick={() => void collectNow()}>
            {busy ? '提交中…' : '立即采集'}
          </button>
          <button type="button" className="btn-secondary" onClick={reload}>刷新</button>
        </div>
      </div>

      {error ? <ErrorBanner message={error} onRetry={reload} /> : null}

      {diagnostics.length > 0 ? (
        <Card
          title="诊断"
          hint={`需关注 ${summary.attention ?? 0} 项`}
        >
          <ul className="diagnostics">
            {diagnostics.map((item) => (
              <li key={item.key} className={`diagnostic diag-${item.level}`}>
                <span className={`diag-dot diag-dot-${item.level}`} aria-hidden="true" />
                <div>
                  <strong>{item.title}</strong>
                  <p className="diag-detail" title={item.detail}>{item.detail}</p>
                  {item.hint ? <p className="diag-hint">{item.hint}</p> : null}
                </div>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}

      <div className="stat-grid">
        <StatCard label="CPU 使用率" value={formatPercent(metrics.cpu_usage_percent)} tone={toneFor(metrics.cpu_usage_percent)} />
        <StatCard
          label="内存占用"
          value={formatPercent(memoryPercent(memory))}
          foot={`${mb(memory.used_mb)} / ${mb(memory.total_mb)}`}
          tone={toneFor(memoryPercent(memory))}
        />
        <StatCard
          label="1 分钟负载"
          value={formatNumber(load.load_1, 2)}
          foot={`5 分钟 ${formatNumber(load.load_5, 2)} · 15 分钟 ${formatNumber(load.load_15, 2)}`}
        />
        <StatCard
          label="最高温度"
          value={metrics.hottest_temperature_c === null || metrics.hottest_temperature_c === undefined ? '—' : `${formatNumber(metrics.hottest_temperature_c, 0)} °C`}
          foot={`网络 ↓ ${rate(data.network?.rx_bytes_per_second)} ↑ ${rate(data.network?.tx_bytes_per_second)}`}
          tone={metrics.hottest_temperature_c !== null && metrics.hottest_temperature_c !== undefined && metrics.hottest_temperature_c >= 85 ? 'warn' : 'default'}
        />
      </div>

      {gpus.length > 0 ? (
        <Card title="GPU" hint={`${gpus.length} 张`}>
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr><th>#</th><th>型号</th><th>利用率</th><th>显存</th><th>温度</th></tr>
              </thead>
              <tbody>
                {gpus.map((gpu) => (
                  <tr key={String(gpu.index)}>
                    <td className="cell-muted">{gpu.index ?? '—'}</td>
                    <td className="cell-strong">{gpu.name ?? '未采集'}</td>
                    <td style={{ minWidth: 140 }}><Meter value={gpu.utilization_percent ?? null} /></td>
                    <td className="cell-muted">
                      {mb(gpu.memory_used_mb)} / {mb(gpu.memory_total_mb)}
                      {gpu.memory_total_mb ? ` · ${gpuPercent(gpu.memory_used_mb, gpu.memory_total_mb)}` : ''}
                    </td>
                    <td className="cell-muted">{gpu.temperature_c === null || gpu.temperature_c === undefined ? '—' : `${formatNumber(gpu.temperature_c, 0)} °C`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {gpuProcesses.length > 0 ? (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr><th>GPU</th><th>PID</th><th>用户</th><th>显存</th><th>命令</th></tr>
                </thead>
                <tbody>
                  {gpuProcesses.map((item, index) => (
                    <tr key={`${item.pid ?? index}`}>
                      <td className="cell-muted">{item.index ?? '—'}</td>
                      <td className="cell-muted">{item.pid ?? '—'}</td>
                      <td className="cell-muted">{item.username ?? '—'}</td>
                      <td className="cell-muted">{mb(item.memory_used_mb)}</td>
                      <td className="cell-strong" title={item.command ?? ''}>{item.command ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </Card>
      ) : null}

      <div className="home-columns">
        <Card title="磁盘" hint={`${mounts.length} 个挂载点`}>
          {mounts.length === 0 ? (
            <Loading text="没有磁盘数据" />
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr><th>挂载点</th><th>设备</th><th>使用率</th><th>已用 / 总量</th></tr>
                </thead>
                <tbody>
                  {mounts.map((mount) => (
                    <tr key={mount.mountpoint ?? mount.filesystem}>
                      <td className="cell-strong">{mount.mountpoint ?? '—'}</td>
                      <td className="cell-muted">{mount.filesystem ?? '—'}</td>
                      <td style={{ minWidth: 140 }}><Meter value={percentValue(mount.percent)} /></td>
                      <td className="cell-muted">{mount.used ?? '—'} / {mount.size ?? '—'}（可用 {mount.available ?? '—'}）</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <Card title="登录会话" hint={`${sessions.length} 个`}>
          {sessions.length === 0 ? (
            <Loading text="当前没有登录会话" />
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr><th>用户</th><th>终端</th><th>来源</th><th>登录时间</th></tr>
                </thead>
                <tbody>
                  {sessions.map((session, index) => (
                    <tr key={`${session.username}-${session.terminal}-${index}`}>
                      <td className="cell-strong">{session.username ?? '—'}</td>
                      <td className="cell-muted">{session.terminal ?? '—'}</td>
                      <td className="cell-muted">{session.remote_host ?? '本地'}</td>
                      <td className="cell-muted">{session.login_at ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>

      <Card
        title="进程 TOP"
        hint={`进程总数 ${formatNumber(metrics.total_processes)}`}
        action={
          <div className="tabs tabs-inline">
            <button type="button" className={`tab${processTab === 'cpu' ? ' is-active' : ''}`} onClick={() => setProcessTab('cpu')}>CPU</button>
            <button type="button" className={`tab${processTab === 'memory' ? ' is-active' : ''}`} onClick={() => setProcessTab('memory')}>内存</button>
          </div>
        }
      >
        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr><th>用户</th><th>PID</th><th>CPU</th><th>内存</th><th>运行时长</th><th>命令</th></tr>
            </thead>
            <tbody>
              {processes.length === 0 ? (
                <EmptyRow colSpan={6} text="没有进程数据" />
              ) : (
                processes.map((row, index) => (
                  <tr key={`${row.pid ?? index}`}>
                    <td className="cell-muted">{row.username ?? '—'}</td>
                    <td className="cell-muted">{row.pid ?? '—'}</td>
                    <td className="cell-muted">{formatPercent(row.cpu_percent)}</td>
                    <td className="cell-muted">{formatPercent(row.mem_percent)}</td>
                    <td className="cell-muted">{row.elapsed ?? '—'}</td>
                    <td className="cell-strong" title={row.command ?? ''}>{row.command ?? '—'}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </Card>

      <div className="home-columns">
        <Card title="账号" hint={`${data.users.length} 个`}>
          {data.users.length === 0 ? (
            <Loading text="没有账号数据" />
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr><th>用户</th><th>状态</th><th>家目录</th><th>/data</th><th>GPU</th><th>问题</th></tr>
                </thead>
                <tbody>
                  {data.users.map((user) => (
                    <tr key={user.username}>
                      <td>
                        <span className="cell-strong">{user.username}</span>
                        <span className="cell-sub">{[user.uid !== null && user.uid !== undefined ? `uid ${user.uid}` : null, user.primary_group].filter((part) => Boolean(part)).join(' · ')}</span>
                      </td>
                      <td><Pill text={user.state === 'missing' ? '缺失' : '存在'} tone={user.state === 'missing' ? 'danger' : 'ok'} /></td>
                      <td className="cell-muted">{user.home_exists ? formatBytes(user.home_size_bytes) : '不存在'}</td>
                      <td className="cell-muted">{user.data_exists ? formatBytes(user.data_size_bytes) : '—'}</td>
                      <td className="cell-muted">
                        {user.gpu_memory_mb ? `${formatNumber(user.gpu_memory_mb)} MB` : '—'}
                        {user.gpu_process_count ? ` · ${user.gpu_process_count} 进程` : ''}
                      </td>
                      <td className="cell-muted">{(user.issues ?? []).join('；') || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <Card title="采集健康" hint={`样本 ${data.collection_uptime?.samples ?? 0} / 期望 ${data.collection_uptime?.expected ?? 0}`}>
          {data.stage_timings && data.stage_timings.length > 0 ? (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr><th>阶段</th><th>耗时</th><th>结果</th></tr>
                </thead>
                <tbody>
                  {(data.stage_timings as StageTimingRow[]).map((stage) => (
                    <tr key={stage.stage}>
                      <td className="cell-strong">{stage.stage}</td>
                      <td className="cell-muted">{formatNumber(stage.ms)} ms</td>
                      <td>
                        <Pill text={stage.ok === false ? '失败' : '成功'} tone={stage.ok === false ? 'danger' : 'ok'} />
                        {stage.error ? <span className="cell-sub">{stage.error}</span> : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Loading text="没有阶段耗时数据" />
          )}
        </Card>
      </div>

      <div className="home-columns">
        <Card title="告警" hint={`${data.alerts.length} 条`}>
          {data.alerts.length === 0 ? (
            <Loading text="该主机没有关联告警" />
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr><th>级别</th><th>告警</th><th>状态</th><th>创建时间</th></tr>
                </thead>
                <tbody>
                  {data.alerts.map((alert) => (
                    <tr key={alert.id}>
                      <td><Pill text={severityLabel(alert.severity)} tone={severityTone(alert.severity)} /></td>
                      <td className="cell-strong" title={alert.title}>{alert.title}</td>
                      <td className="cell-muted">{alertStatusLabel(alert.status)}</td>
                      <td className="cell-muted">{formatTime(alert.created_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <Card title="检查项" hint={`${data.checks.length} 项`}>
          {data.checks.length === 0 ? (
            <Loading text="没有检查项" />
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr><th>检查</th><th>状态</th><th>延迟</th><th>时间</th></tr>
                </thead>
                <tbody>
                  {data.checks.map((check, index) => (
                    <tr key={`${check.check_name ?? index}`}>
                      <td className="cell-strong">{check.check_name ?? check.check_type ?? '—'}</td>
                      <td><Pill text={check.status} tone={check.status === 'ok' ? 'ok' : check.status === 'fail' ? 'danger' : 'muted'} /></td>
                      <td className="cell-muted">{check.latency_ms === null || check.latency_ms === undefined ? '—' : `${formatNumber(check.latency_ms)} ms`}</td>
                      <td className="cell-muted">{formatTime(check.checked_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}

/** Memory used percentage from the `{used_mb,total_mb}` pair. */
function memoryPercent(memory: NonNullable<HostMetrics['memory']>): number | null {
  const used = Number(memory.used_mb);
  const total = Number(memory.total_mb);
  if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0) return null;
  return (used / total) * 100;
}

/** GPU memory percentage as a display string. */
function gpuPercent(used: unknown, total: unknown): string {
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
