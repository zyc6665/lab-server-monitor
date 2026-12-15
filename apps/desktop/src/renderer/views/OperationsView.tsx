/**
 * 操作中心 — 「现在有什么需要处理」的单一入口（管理员）。
 *
 * 服务端 `/api/operations` 已经把这些合成一个快照：待处理告警、失败/超时任务、
 * 账号与磁盘风险、最近审计。这里只做呈现与就地操作（确认、立即运行），
 * 不重复计算任何指标。
 */
import { useState } from 'react';
import type { AlertRow, OperationsResponse } from '../api-types';
import type { Identity } from '../../shared/types';
import { formatNumber, formatPercent, formatTime, postJson } from '../bridge';
import { ageLabel } from './live-data';
import { Card, EmptyRow, ErrorBanner, Loading, Pill, StatCard } from '../components';
import { severityLabel, severityTone } from '../nav';
import { usePolled } from '../usePoll';
import { AlertDialog } from './AlertsView';
import { HourStrip } from './MonitoringProgress';
import { Reservations } from './Reservations';

/** Alert rows in `/api/operations` use `host`; `/api/alerts` uses `host_name`. */
type OperationsAlertRow = AlertRow & { host?: string | null };

const qualityLabels: Record<string, string> = { ok: '正常', partial: '部分缺测', stale: '过期', error: '失败', unsupported: '不支持' };

function CollectionHealth({ data, open }: { data: OperationsResponse; open(host: string): void }) {
  const rows = new Map(data.telemetry?.day.map(row => [row.host, row]));
  const completed = new Map(data.telemetry?.completed_day?.map(row => [row.host, row]));
  const end = data.telemetry?.completed_until;
  const now = Date.parse(data.generated_at);
  return <Card title="采集健康" hint={`事件流连接 ${formatNumber(data.live_status?.clients)} · 表格包含当前小时 · 仅统计采集期间的预期点数`}>
    <div className="table-scroll"><table className="data-table">
      <thead><tr><th>主机 / 采集源</th><th>采样状态</th><th>作业查询</th><th>GPU / 缓存</th><th>有效率 / 缺口</th><th>重连 / 平均时差</th><th>探针单核 / 峰值内存</th></tr></thead>
      <tbody>{data.live_status?.hosts.map(point => {
        const row = rows.get(point.host);
        const stale = point.received_at != null && now - point.received_at > 3 * (point.interval_ms ?? 1000);
        return <tr key={point.host}>
          <td><button type="button" className="btn-link" onClick={() => open(point.host)}>{point.host}</button><div className="muted small">{point.source ?? '—'} {point.interval_ms && `· ${point.interval_ms / 1000} 秒`}</div></td>
          <td><Pill text={stale ? '过期' : qualityLabels[point.quality ?? ''] ?? '无数据'} tone={!stale && point.quality === 'ok' ? 'ok' : 'warn'} /> {point.received_at && ageLabel(point.received_at, now)}</td>
          <td>{stale ? '过期' : qualityLabels[point.jobs_quality ?? ''] ?? '等待更新'}</td>
          <td>{formatNumber(point.cards)} 张 / {formatNumber(point.points)} 点</td>
          <td>{row?.expected ? `${formatPercent(100 * row.valid / row.expected)} / ${row.expected - row.samples} 点` : '—'}</td>
          <td title="中心收数时间减去主机采样时间，包含两端时钟偏差">{formatNumber(row?.reconnects)} / {formatNumber(row?.lag_ms)} ms</td>
          <td>{formatNumber(point.probe_cpu, 2)}% / {point.probe_peak_kib == null ? '—' : `${formatNumber(point.probe_peak_kib / 1024, 1)} MiB`}</td>
        </tr>;
      })}{!data.live_status?.hosts.length && <EmptyRow colSpan={7} text="暂无主机" />}</tbody>
    </table></div>
    {end && <div className="coverage">
      <div>截至 {formatTime(new Date(end).toISOString())} 的 24 个整点时段 · 从左到右由早到晚</div>
      {data.live_status?.hosts.map(point => <HourStrip key={point.host} host={point.host} report={completed.get(point.host)} end={end} />)}
      <div>按有效率和整小时采样覆盖率的较低值着色，旧数据仅看有效率。悬停查看详情。</div>
      <div>灰色无记录 · 青色 ≥ 99% · 黄色 ≥ 95% · 红色低于 95%</div>
    </div>}
  </Card>;
}

export function OperationsView(props: {
  identity: Identity;
  onOpenHost(name: string): void;
  onNavigate(screen: 'alerts' | 'hosts' | 'tasks' | 'disk' | 'access'): void;
}): React.JSX.Element {
  const { data, error, loading, reload } = usePolled<OperationsResponse>('/api/operations', 30_000);
  const [openAlert, setOpenAlert] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyTask, setBusyTask] = useState<string | null>(null);

  async function runTask(name: string): Promise<void> {
    setBusyTask(name);
    setNotice(null);
    try {
      const result = await postJson<{ run_id?: number }>(
        `/api/system/tasks/${encodeURIComponent(name)}/run`,
      );
      setNotice(`已触发 ${name}${result.run_id ? `（运行 #${result.run_id}）` : ''}`);
      reload();
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : `触发 ${name} 失败`);
    } finally {
      setBusyTask(null);
    }
  }

  async function acknowledge(id: number): Promise<void> {
    setNotice(null);
    try {
      await postJson(`/api/alerts/${id}/ack`, {});
      setNotice(`告警 #${id} 已确认`);
      reload();
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : '确认失败');
    }
  }

  const summary = data?.summary;
  const alerts = data?.alerts.items ?? [];
  const problems = data?.tasks.items ?? [];
  const diskHosts = data?.disk.hosts ?? [];
  const conflicts = data?.accounts.conflicts ?? [];
  const unmatched = data?.accounts.unmatched ?? [];
  const audit = data?.recent.audit ?? [];

  return (
    <div className="home">
      <div className="home-head">
        <div>
          <h1>操作中心</h1>
          <p className="home-sub">
            快照 {formatTime(data?.generated_at)}
            {notice ? ` ｜ ${notice}` : ''}
          </p>
        </div>
        <div className="home-head-actions">
          <button type="button" className="btn-secondary" onClick={() => props.onNavigate('alerts')}>
            全部告警
          </button>
          <button type="button" className="btn-secondary" onClick={reload}>刷新</button>
        </div>
      </div>

      {error ? <ErrorBanner message={error} onRetry={reload} /> : null}
      {loading && !data ? <Loading /> : null}

      <div className="stat-grid">
        <StatCard
          label="待处理告警"
          tone={summary?.alerts_active ? 'warn' : 'default'}
          onClick={() => props.onNavigate('alerts')}
          value={formatNumber(summary?.alerts_active)}
          foot={`${formatNumber(summary?.alerts_unassigned)} 条未指派`}
        />
        <StatCard
          label="超 SLA 告警"
          tone={summary?.alerts_overdue ? 'danger' : 'default'}
          onClick={() => props.onNavigate('alerts')}
          value={formatNumber(summary?.alerts_overdue)}
          foot="超过处理时限"
        />
        <StatCard
          label="异常任务"
          tone={summary?.tasks_failed ? 'danger' : summary?.tasks_overdue ? 'warn' : 'default'}
          onClick={() => props.onNavigate('tasks')}
          value={formatNumber((summary?.tasks_failed ?? 0) + (summary?.tasks_overdue ?? 0))}
          foot={`${formatNumber(summary?.tasks_failed)} 失败 · ${formatNumber(summary?.tasks_overdue)} 超时`}
        />
        <StatCard
          label="磁盘风险"
          tone={summary?.disk_critical ? 'danger' : summary?.disk_warning ? 'warn' : 'default'}
          onClick={() => props.onNavigate('disk')}
          value={formatNumber((summary?.disk_warning ?? 0) + (summary?.disk_critical ?? 0))}
          foot={`${formatNumber(summary?.disk_critical)} 严重 · ${formatNumber(summary?.disk_warning)} 警告`}
        />
        <StatCard
          label="账号不一致"
          tone={summary?.links_conflict || summary?.links_unmatched ? 'warn' : 'default'}
          onClick={() => props.onNavigate('access')}
          value={formatNumber((summary?.links_conflict ?? 0) + (summary?.links_unmatched ?? 0))}
          foot={`${formatNumber(summary?.links_conflict)} 冲突 · ${formatNumber(summary?.links_unmatched)} 未匹配`}
        />
        <StatCard
          label="成员未开通登录"
          tone={summary?.members_without_login ? 'warn' : 'default'}
          onClick={() => props.onNavigate('access')}
          value={formatNumber(summary?.members_without_login)}
          foot="活跃但无登录账号"
        />
      </div>

      {data?.live_status && <CollectionHealth data={data} open={props.onOpenHost} />}
      {data?.reservations && <Reservations data={data.reservations} reload={reload} />}
      <Card
        title="待处理告警"
        hint={`${data?.alerts.active_count ?? 0} 条活动 · ${formatNumber(summary?.alerts_unconfirmed)} 条送达未确认 · ${formatNumber(summary?.alerts_retrying_or_failed)} 条重试中或重试耗尽`}
        action={<button type="button" className="btn-link" onClick={() => props.onNavigate('alerts')}>查看全部</button>}
      >
        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th>级别</th>
                <th>告警</th>
                <th>主机</th>
                <th>负责人</th>
                <th>创建时间</th>
                <th>SLA</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {alerts.length === 0 ? (
                <EmptyRow colSpan={7} text="没有待处理的告警" />
              ) : (
                alerts.map((alert) => {
                  const overdue = isOverdue(alert.sla_due_at);
                  const hostName = (alert as OperationsAlertRow).host ?? alert.host_name;
                  return (
                    <tr key={alert.id} className="row-clickable" onClick={() => setOpenAlert(alert.id)}>
                      <td>
                        <Pill text={severityLabel(alert.severity)} tone={severityTone(alert.severity)} />
                      </td>
                      <td>{alert.title}</td>
                      <td className="cell-muted">
                        {hostName ? (
                          <button
                            type="button"
                            className="btn-link"
                            onClick={(event) => {
                              event.stopPropagation();
                              props.onOpenHost(hostName);
                            }}
                          >
                            {hostName}
                          </button>
                        ) : '—'}
                      </td>
                      <td className="cell-muted">{alert.assignee ?? '未指派'}</td>
                      <td className="cell-muted">{formatTime(alert.created_at)}</td>
                      <td className="cell-muted">
                        {overdue ? <Pill text="已超时" tone="danger" /> : formatTime(alert.sla_due_at)}
                      </td>
                      <td className="cell-actions">
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={(event) => {
                            event.stopPropagation();
                            void acknowledge(alert.id);
                          }}
                        >
                          确认
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </Card>

      <div className="split-grid">
        <Card
          title="异常任务"
          hint={`${data?.tasks.failed_count ?? 0} 失败 · ${data?.tasks.overdue_count ?? 0} 超时`}
          action={<button type="button" className="btn-link" onClick={() => props.onNavigate('tasks')}>任务中心</button>}
        >
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>任务</th>
                  <th>上次结果</th>
                  <th>下次运行</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {problems.length === 0 ? (
                  <EmptyRow colSpan={4} text="所有任务按计划运行" />
                ) : (
                  problems.map((task) => (
                    <tr key={task.name}>
                      <td>
                        {task.name}
                        <span className="cell-note">{task.schedule}</span>
                      </td>
                      <td className="cell-muted">
                        {task.last_ok === false ? (
                          <Pill text="失败" tone="danger" />
                        ) : task.running ? (
                          <Pill text="运行中" tone="muted" />
                        ) : (
                          <Pill text="超时未运行" tone="warn" />
                        )}
                        {task.last_error ? (
                          <span className="cell-note">{task.last_error}</span>
                        ) : null}
                      </td>
                      <td className="cell-muted">{formatTime(task.next_run_at)}</td>
                      <td className="cell-actions">
                        <button
                          type="button"
                          className="btn-secondary"
                          disabled={busyTask === task.name || task.running}
                          onClick={() => void runTask(task.name)}
                        >
                          {busyTask === task.name ? '已提交' : '立即运行'}
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </Card>

        <Card title="磁盘风险" hint={`${diskHosts.length} 台主机`}>
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>主机</th>
                  <th>状态</th>
                  <th>风险项</th>
                  <th>采集时间</th>
                </tr>
              </thead>
              <tbody>
                {diskHosts.length === 0 ? (
                  <EmptyRow colSpan={4} text="没有达到阈值的主机" />
                ) : (
                  diskHosts.map((row) => (
                    <tr key={row.host} className="row-clickable" onClick={() => props.onOpenHost(row.host)}>
                      <td>{row.host}</td>
                      <td>
                        <Pill text={row.status === 'critical' ? '严重' : '警告'} tone={row.status === 'critical' ? 'danger' : 'warn'} />
                      </td>
                      <td className="cell-muted">
                        {formatNumber(row.critical)} 严重 · {formatNumber(row.warning)} 警告
                      </td>
                      <td className="cell-muted">{formatTime(row.collected_at)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </Card>
      </div>

      {conflicts.length > 0 || unmatched.length > 0 ? (
        <div className="split-grid">
          <LinkTable title="账号关联冲突" rows={conflicts} empty="没有账号冲突" />
          <LinkTable title="未匹配账号" rows={unmatched} empty="没有未匹配账号" />
        </div>
      ) : null}

      <Card title="最近操作" hint="审计日志">
        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th>时间</th>
                <th>操作者</th>
                <th>动作</th>
                <th>目标</th>
                <th>来源</th>
                <th>结果</th>
              </tr>
            </thead>
            <tbody>
              {audit.length === 0 ? (
                <EmptyRow colSpan={6} text="没有最近的审计记录" />
              ) : (
                audit.map((row) => (
                  <tr key={row.id}>
                    <td className="cell-muted">{formatTime(row.at)}</td>
                    <td className="cell-muted">{row.actor ?? '—'}</td>
                    <td>{row.action}</td>
                    <td className="cell-muted">{row.target ?? '—'}</td>
                    <td className="cell-muted">{row.ip ?? '—'}</td>
                    <td className="cell-muted">
                      {row.result === 'ok' ? <Pill text="成功" tone="ok" /> : <Pill text={row.result ?? '—'} tone="muted" />}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </Card>

      {openAlert !== null ? (
        <AlertDialog
          alertId={openAlert}
          identity={props.identity}
          canManage
          onClose={() => setOpenAlert(null)}
          onChanged={(message) => {
            setNotice(message);
            reload();
          }}
          onOpenHost={(name) => {
            setOpenAlert(null);
            props.onOpenHost(name);
          }}
        />
      ) : null}
    </div>
  );
}

/** True when an ISO deadline is in the past. */
export function isOverdue(value: string | null | undefined): boolean {
  if (!value) return false;
  const at = Date.parse(value);
  return Number.isFinite(at) && at < Date.now();
}

/** One account-link table (conflict / unmatched). */
function LinkTable(props: {
  title: string;
  rows: OperationsResponse['accounts']['conflicts'];
  empty: string;
}): React.JSX.Element {
  return (
    <Card title={props.title} hint={`${props.rows.length} 条`}>
      <div className="table-scroll">
        <table className="data-table">
          <thead>
            <tr>
              <th>主机</th>
              <th>账号</th>
              <th>成员</th>
              <th>更新时间</th>
            </tr>
          </thead>
          <tbody>
            {props.rows.length === 0 ? (
              <EmptyRow colSpan={4} text={props.empty} />
            ) : (
              props.rows.map((row) => (
                <tr key={row.id}>
                  <td>{row.host ?? '—'}</td>
                  <td>{row.username ?? '—'}</td>
                  <td className="cell-muted">{row.member_name ?? (row.member_id ? `#${row.member_id}` : '—')}</td>
                  <td className="cell-muted">{formatTime(row.updated_at)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </Card>
  );
}
