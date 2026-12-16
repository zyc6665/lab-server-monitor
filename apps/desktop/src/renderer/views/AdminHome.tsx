/** Administrator home: the work queue, most urgent first. */
import { useState } from 'react';
import {
  AlertTriangle,
  Bell,
  HardDrive,
  Cpu,
  Server,
  RefreshCw,
  Users,
} from 'lucide-react';
import type { HostsResponse, ReservationData } from '../api-types';
import type { FeedState } from '../events';
import type { Identity } from '../../shared/types';
import { postJson, formatNumber, formatTime } from '../bridge';
import { LaunchProgress } from './LoginView';
import { MonitorWall, type WallCompute } from './MonitorWall';
import { ErrorBanner } from '../components';
import { usePolled } from '../usePoll';
import {
  DashBadge,
  DashEmpty,
  DashPanel,
  DashRow,
  DashSection,
  DashStat,
  type DashTone,
} from './DashboardParts';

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

interface OperationDiskHost {
  host: string;
  status: string;
  warning?: unknown;
  critical?: unknown;
  collected_at?: string | null;
}

export interface OperationsPayload {
  reservations?: ReservationData;
  generated_at?: string;
  summary: {
    alerts_active: number;
    alerts_unconfirmed?: number;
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
  disk?: { warning: number; critical: number; hosts?: OperationDiskHost[] };
}

const SEVERITY_LABEL: Record<string, string> = {
  critical: '严重',
  warning: '警告',
  info: '提示',
};

/** Severity → dashboard tone. */
function severityTone(severity: string): DashTone {
  if (severity === 'critical') return 'danger';
  if (severity === 'warning') return 'warn';
  return 'muted';
}

const MAX_ALERTS = 3;
const MAX_TASKS = 3;

export function AdminHome(props: {
  identity: Identity;
  wall: boolean;
  feedState: FeedState;
  onNavigate(screen: 'alerts' | 'hosts' | 'access' | 'tasks' | 'disk' | 'compute' | 'users'): void;
  onOpenHost(name: string): void;
  onInspect?(host: string, containerRef: string, containerName?: string): void;
}): React.JSX.Element {
  const { data, error, reload } = usePolled<OperationsPayload>('/api/operations');
  const fleet = usePolled<HostsResponse>('/api/overview');
  const compute = usePolled<WallCompute>('/api/compute', 60_000);
  const hosts = fleet.data?.hosts ?? [];
  const [actionError, setActionError] = useState('');
  const [acking, setAcking] = useState<number | null>(null);

  async function acknowledge(alert: OperationAlert): Promise<void> {
    if (acking !== null) return;
    setActionError('');
    setAcking(alert.id);
    try {
      await postJson(`/api/alerts/${alert.id}/ack`);
      reload();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : '未能确认告警');
    } finally {
      setAcking(null);
    }
  }

  const summary = data?.summary;
  const alerts = data?.alerts.items ?? [];
  const tasks = data?.tasks.items ?? [];
  const diskHosts = data?.disk?.hosts ?? [];

  const diskRisk = (summary?.disk_warning ?? 0) + (summary?.disk_critical ?? 0);
  const taskIssues = (summary?.tasks_failed ?? 0) + (summary?.tasks_overdue ?? 0);

  const accountReminders = ([
    { key: 'no-login', label: '成员未绑定登录账号', count: summary?.members_without_login ?? 0, tone: 'warn' },
    { key: 'conflict', label: '账号绑定冲突', count: summary?.links_conflict ?? 0, tone: 'danger' },
    { key: 'unmatched', label: '未匹配的服务器账号', count: summary?.links_unmatched ?? 0, tone: 'warn' },
  ] as const).filter((item) => item.count > 0);

  const visibleAlerts = alerts.slice(0, MAX_ALERTS);
  const visibleTasks = tasks.slice(0, MAX_TASKS);
  const attentionEmpty = visibleAlerts.length === 0 && visibleTasks.length === 0 && accountReminders.length === 0 && !diskRisk;

  if (props.wall) return <MonitorWall
    hosts={fleet.data?.hosts ?? null} operations={data} compute={compute.data}
    feedState={props.feedState} onNavigate={props.onNavigate} onOpenHost={props.onOpenHost} onInspect={props.onInspect}
    failures={[fleet.error && '主机', error && '告警', compute.error && '算力'].filter((label): label is string => !!label)}
    onRetry={() => { reload(); fleet.reload(); compute.reload(); }}
  />;

  if (!data) return error
    ? <ErrorBanner message={error} onRetry={reload} />
    : <div className="ll-content"><LaunchProgress message="正在同步工作台…" /></div>;

  return (
    <div className="ll-dash">
      <header className="ll-dash-head">
        <div>
          <h1>待办总览</h1>
          <p className="ll-dash-sub">任务异常 {taskIssues} 项 · 磁盘风险 {diskRisk} 项 · 更新于 {formatTime(data.generated_at)}</p>
        </div>
        <div className="ll-dash-actions">
          <button type="button" className="ll-dash-btn primary" onClick={() => { reload(); fleet.reload(); compute.reload(); }}>
            <RefreshCw size={15} strokeWidth={2} />
            刷新
          </button>
        </div>
      </header>

      {actionError && <ErrorBanner message={actionError} />}
      {error ? <ErrorBanner message={error} onRetry={reload} /> : null}

      {fleet.error && <ErrorBanner message={fleet.error} onRetry={fleet.reload} />}
      {compute.error && <ErrorBanner message={compute.error} onRetry={compute.reload} />}
      <div className="ll-dash-stats">
        <DashStat icon={Server} label="在线主机"
          value={formatNumber(fleet.data?.summary.online)}
          unit={fleet.data ? '/ ' + hosts.length : undefined}
          onClick={() => props.onNavigate?.('hosts')} />
        <DashStat icon={Cpu} label="空载 GPU 主机"
          value={formatNumber(compute.data?.idle_hosts.length)}
          unit="台"
          onClick={() => props.onNavigate?.('compute')} />
        <DashStat icon={Bell} label="待认领告警"
          value={formatNumber(summary?.alerts_unassigned)}
          unit="条"
          tone={summary?.alerts_overdue ? 'danger' : 'accent'}
          onClick={() => props.onNavigate?.('alerts')} />
      </div>

      <DashSection
        title="需要关注"
        hint={`活动告警 ${data.alerts.active_count} 条 · 超时 ${data.alerts.overdue_count} 条`}
        action={
          <button type="button" className="ll-dash-link" onClick={() => props.onNavigate?.('alerts')}>
            全部告警
          </button>
        }
      >
        <DashPanel>
          {attentionEmpty ? (
            <DashEmpty text="暂无待办事项" />
          ) : (
            <>
              {visibleAlerts.map((alert) => (
                <DashRow
                  key={`alert-${alert.id}`}
                  icon={Bell}
                  tone={severityTone(alert.severity)}
                  title={alert.title}
                  subtitle={`${alert.host} · 负责人 ${alert.assignee ?? '未指派'}${alert.sla_due_at ? ' · 截止 ' + formatTime(alert.sla_due_at) : ''}`}
                  meta={<DashBadge text={SEVERITY_LABEL[alert.severity] ?? alert.severity} tone={severityTone(alert.severity)} />}
                  arrow={false}
                  onClick={() => props.onNavigate?.('alerts')}
                  trailing={
                    <button
                      type="button"
                      className="ll-dash-ack"
                      disabled={acking !== null}
                      onClick={() => void acknowledge(alert)}
                    >
                      {acking === alert.id ? '处理中…' : '确认'}
                    </button>
                  }
                />
              ))}

              {visibleTasks.map((task) => {
                const tone: DashTone = task.running ? 'muted' : task.last_ok === false ? 'danger' : 'warn';
                const statusText = task.running ? '执行中' : task.last_ok === false ? '失败' : '超时';
                return (
                  <DashRow
                    key={`task-${task.name}`}
                    icon={AlertTriangle}
                    tone={tone}
                    onClick={() => props.onNavigate?.('tasks')}
                    title={task.name}
                    subtitle={task.last_error ?? `连续失败 ${task.failure_count} 次`}
                    subtitleError={Boolean(task.last_error)}
                    meta={<DashBadge text={statusText} tone={tone} />}
                  />
                );
              })}

              {diskRisk > 0 && <DashRow icon={HardDrive} tone={summary?.disk_critical ? 'danger' : 'warn'}
                title={`发现 ${diskRisk} 项磁盘风险`}
                subtitle={diskHosts.slice(0, 3).map(item => item.host).join('、')}
                onClick={() => props.onNavigate?.('disk')} />}
              {accountReminders.map((item) => (
                <DashRow
                  key={`acct-${item.key}`}
                  icon={Users}
                  tone={item.tone}
                  title={item.label}
                  subtitle="核对账号绑定"
                  meta={formatNumber(item.count)}
                  onClick={() => props.onNavigate?.('access')}
                />
              ))}
            </>
          )}
        </DashPanel>
      </DashSection>

      <DashSection title="主机状态" action={
        <button type="button" className="ll-dash-link" onClick={() => props.onNavigate?.('hosts')}>全部主机</button>
      }>
        <DashPanel>
          {hosts.length ? hosts.slice(0, 4).map(host => (
            <DashRow key={host.name} icon={Server} tone={host.online ? 'ok' : 'danger'}
              title={host.name} subtitle={[host.group, host.host].filter(Boolean).join(' · ')}
              meta={<span className="ll-dash-member-meta">
                <span className="ll-dash-row-end">上次采集 {formatTime(host.collected_at)}</span>
                <DashBadge text={host.online ? '在线' : '离线'} tone={host.online ? 'ok' : 'danger'} />
              </span>}
              onClick={() => props.onOpenHost?.(host.name)} />
          )) : <DashEmpty text={fleet.data ? '尚未添加主机' : fleet.error ? '主机清单暂不可用' : '正在读取主机清单…'} tone="muted" icon={Server} />}
        </DashPanel>
      </DashSection>
    </div>
  );
}
