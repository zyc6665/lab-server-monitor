/** Administrator home: the work queue, most urgent first. */
import { useState } from 'react';
import type { Identity } from '../../shared/types';
import { bridge, formatNumber, formatTime } from '../bridge';
import { Card, EmptyRow, ErrorBanner, Loading, Pill, StatCard } from '../components';
import { usePolled } from '../usePoll';

interface OperationAlert {
  id: number;
  host: string;
  severity: string;
  title: string;
  status: string;
  assignee: string | null;
  created_at: string | null;
  sla_due_at: string | null;
}

interface OperationTask {
  name: string;
  schedule: string;
  running: boolean | null;
  last_ok: boolean | null;
  last_error: string | null;
  last_finished_at: string | null;
  next_run_at: string | null;
  failure_count: number;
}

interface OperationsPayload {
  generated_at?: string;
  summary: {
    alerts_active: number;
    alerts_unassigned: number;
    alerts_overdue: number;
    tasks_failed: number;
    tasks_overdue: number;
    links_conflict: number;
    links_unmatched: number;
    disk_warning: number;
    disk_critical: number;
    members_without_login: number;
  };
  alerts: { active_count: number; unassigned_count: number; overdue_count: number; items: OperationAlert[] };
  tasks: { failed_count: number; overdue_count: number; items: OperationTask[] };
  accounts?: { conflict_count: number; unmatched_count: number };
  disk?: { warning_count: number; critical_count: number; hosts?: Array<{ host: string; status: string }> };
}

const SEVERITY_LABEL: Record<string, string> = {
  critical: '严重',
  warning: '警告',
  info: '提示',
};

/** Severity pill tone. */
function severityTone(severity: string): 'danger' | 'warn' | 'muted' {
  if (severity === 'critical') return 'danger';
  if (severity === 'warning') return 'warn';
  return 'muted';
}

export function AdminHome(props: {
  identity: Identity;
  onNavigate?(screen: 'alerts' | 'hosts'): void;
}): React.JSX.Element {
  const { data, error, loading, reload } = usePolled<OperationsPayload>('/api/operations');
  const [acking, setAcking] = useState<number | null>(null);

  async function acknowledge(alert: OperationAlert): Promise<void> {
    if (acking !== null) return;
    setAcking(alert.id);
    try {
      await bridge().api.request(`/api/alerts/${alert.id}/ack`, { method: 'POST' });
      reload();
    } finally {
      setAcking(null);
    }
  }

  const tasks = data?.tasks.items ?? [];
  const alerts = data?.alerts.items ?? [];
  const summary = data?.summary;

  return (
    <div className="home">
      <div className="home-head">
        <div>
          <h1>待办总览</h1>
          <p className="home-sub">
            按严重度和截止时间排列 · 更新于 {formatTime(data?.generated_at)}
          </p>
        </div>
        <div className="home-head-actions">
          <button type="button" className="btn-secondary" onClick={reload}>刷新</button>
          <button type="button" className="btn-secondary" onClick={() => void bridge().api.openWebPage('/operations')}>
            操作中心
          </button>
        </div>
      </div>

      {error ? <ErrorBanner message={error} onRetry={reload} /> : null}

      <div className="stat-grid">
        <StatCard
          label="活动告警"
          value={formatNumber(summary?.alerts_active)}
          foot={summary ? `未指派 ${summary.alerts_unassigned} · 超时 ${summary.alerts_overdue}` : undefined}
          tone={(summary?.alerts_overdue ?? 0) > 0 ? 'danger' : (summary?.alerts_active ?? 0) > 0 ? 'warn' : 'default'}
          onClick={() => props.onNavigate?.('alerts')}
        />
        <StatCard
          label="任务异常"
          value={formatNumber((summary?.tasks_failed ?? 0) + (summary?.tasks_overdue ?? 0))}
          foot={summary ? `失败 ${summary.tasks_failed} · 超时 ${summary.tasks_overdue}` : undefined}
          tone={(summary?.tasks_failed ?? 0) > 0 ? 'danger' : (summary?.tasks_overdue ?? 0) > 0 ? 'warn' : 'default'}
        />
        <StatCard
          label="账号待核对"
          value={formatNumber((summary?.links_conflict ?? 0) + (summary?.links_unmatched ?? 0))}
          foot={summary ? `冲突 ${summary.links_conflict} · 未匹配 ${summary.links_unmatched}` : undefined}
          tone={(summary?.links_conflict ?? 0) > 0 ? 'warn' : 'default'}
          onClick={() => void bridge().api.openWebPage('/users')}
        />
        <StatCard
          label="磁盘风险"
          value={formatNumber((summary?.disk_warning ?? 0) + (summary?.disk_critical ?? 0))}
          foot={summary ? `警告 ${summary.disk_warning} · 严重 ${summary.disk_critical}` : undefined}
          tone={(summary?.disk_critical ?? 0) > 0 ? 'danger' : (summary?.disk_warning ?? 0) > 0 ? 'warn' : 'default'}
          onClick={() => props.onNavigate?.('hosts')}
        />
      </div>

      <div className="home-columns">
        <Card
          title="待处理告警"
          hint={data ? `${data.alerts.active_count} 条活动` : undefined}
          action={
            <button type="button" className="btn-link" onClick={() => props.onNavigate?.('alerts')}>
              查看全部
            </button>
          }
        >
          {loading && !data ? (
            <Loading />
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>级别</th>
                    <th>告警</th>
                    <th>主机</th>
                    <th>负责人</th>
                    <th>SLA</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {alerts.length === 0 ? (
                    <EmptyRow colSpan={6} text="没有活动告警" />
                  ) : (
                    alerts.map((alert) => (
                      <tr key={alert.id}>
                        <td><Pill text={SEVERITY_LABEL[alert.severity] ?? alert.severity} tone={severityTone(alert.severity)} /></td>
                        <td className="cell-strong" title={alert.title}>{alert.title}</td>
                        <td>{alert.host}</td>
                        <td>{alert.assignee ?? '未指派'}</td>
                        <td className="cell-muted">{formatTime(alert.sla_due_at)}</td>
                        <td className="cell-actions">
                          <button
                            type="button"
                            className="btn-link"
                            disabled={acking !== null}
                            onClick={() => void acknowledge(alert)}
                          >
                            {acking === alert.id ? '处理中…' : '确认'}
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <Card title="任务异常" hint={data ? `失败 ${data.tasks.failed_count} · 超时 ${data.tasks.overdue_count}` : undefined}>
          {loading && !data ? (
            <Loading />
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>任务</th>
                    <th>状态</th>
                    <th>最近错误</th>
                    <th>下次执行</th>
                  </tr>
                </thead>
                <tbody>
                  {tasks.length === 0 ? (
                    <EmptyRow colSpan={4} text="所有定时任务正常" />
                  ) : (
                    tasks.map((task) => (
                      <tr key={task.name}>
                        <td className="cell-strong">{task.name}</td>
                        <td>
                          <Pill
                            text={task.running ? '执行中' : task.last_ok === false ? '失败' : '超时'}
                            tone={task.running ? 'muted' : task.last_ok === false ? 'danger' : 'warn'}
                          />
                        </td>
                        <td className="cell-error" title={task.last_error ?? ''}>
                          {task.last_error ?? `连续失败 ${task.failure_count} 次`}
                        </td>
                        <td className="cell-muted">{formatTime(task.next_run_at)}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          )}
        </Card>
    </div>

    <Card title="需要跟进" hint="账号与磁盘">
      <div className="follow-up">
        <button type="button" className="follow-up-item" onClick={() => void bridge().api.openWebPage('/users')}>
          <span>成员未绑定登录账号</span>
          <strong>{formatNumber(summary?.members_without_login)}</strong>
        </button>
        <button type="button" className="follow-up-item" onClick={() => void bridge().api.openWebPage('/users')}>
          <span>账号绑定冲突</span>
          <strong>{formatNumber(summary?.links_conflict)}</strong>
        </button>
        <button type="button" className="follow-up-item" onClick={() => void bridge().api.openWebPage('/users')}>
          <span>未匹配的服务器账号</span>
          <strong>{formatNumber(summary?.links_unmatched)}</strong>
        </button>
        <button type="button" className="follow-up-item" onClick={() => props.onNavigate?.('hosts')}>
          <span>磁盘警告 / 严重</span>
          <strong>
            {formatNumber(summary?.disk_warning)} / {formatNumber(summary?.disk_critical)}
          </strong>
        </button>
      </div>
    </Card>
  </div>
);
}
