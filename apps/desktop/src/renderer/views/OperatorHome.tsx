/** Operator home: fleet health at a glance, without admin-only work queues. */
import type { Identity } from '../../shared/types';
import { bridge, formatNumber, formatPercent, formatTime } from '../bridge';
import { Card, EmptyRow, ErrorBanner, Loading, Meter, Pill, StatCard } from '../components';
import { usePolled } from '../usePoll';

interface OverviewHost {
  name: string;
  host: string | null;
  online: boolean;
  collected_at: string | null;
  cpu_percent: number | null;
  memory_percent: number | null;
  disk_percent: number | null;
  active_alert_count: number;
  group: string;
  owner: string;
  logged_in_user_count: number;
  collected?: unknown;
}

interface OverviewPayload {
  summary: { online: number; offline: number; active_alerts: number };
  hosts: OverviewHost[];
}

export function OperatorHome(props: {
  identity: Identity;
  onNavigate?(screen: 'alerts' | 'hosts'): void;
  onOpenHost?(name: string): void;
}): React.JSX.Element {
  const { data, error, loading, reload } = usePolled<OverviewPayload>('/api/overview');
  const hosts = data?.hosts ?? [];
  const summary = data?.summary;

  return (
    <div className="home">
      <div className="home-head">
        <div>
          <h1>集群状态</h1>
          <p className="home-sub">按最后采集时间排序 · 每 30 秒刷新</p>
        </div>
        <div className="home-head-actions">
          <button type="button" className="btn-secondary" onClick={reload}>刷新</button>
          <button type="button" className="btn-secondary" onClick={() => props.onNavigate?.('hosts')}>
            主机列表
          </button>
          <button type="button" className="btn-secondary" onClick={() => props.onNavigate?.('alerts')}>
            告警
          </button>
        </div>
      </div>

      {error ? <ErrorBanner message={error} onRetry={reload} /> : null}

      <div className="stat-grid">
        <StatCard label="在线主机" value={formatNumber(summary?.online)} foot={`共 ${formatNumber(hosts.length)} 台`} />
        <StatCard
          label="离线主机"
          value={formatNumber(summary?.offline)}
          tone={(summary?.offline ?? 0) > 0 ? 'danger' : 'default'}
        />
        <StatCard
          label="活动告警"
          value={formatNumber(summary?.active_alerts)}
          tone={(summary?.active_alerts ?? 0) > 0 ? 'warn' : 'default'}
          onClick={() => props.onNavigate?.('alerts')}
        />
        <StatCard
          label="有告警的主机"
          value={formatNumber(hosts.filter((host) => (host.active_alert_count ?? 0) > 0).length)}
        />
      </div>

      <Card title="主机" hint={`${hosts.length} 台`}>
        {loading && !data ? (
          <Loading />
        ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>主机</th>
                    <th>状态</th>
                    <th>CPU</th>
                    <th>内存</th>
                    <th>磁盘</th>
                    <th>告警</th>
                    <th>最后采集</th>
                  </tr>
                </thead>
                <tbody>
                  {hosts.length === 0 ? (
                    <EmptyRow colSpan={7} text="还没有主机，先在网页版设置里添加" />
                  ) : (
                    hosts.map((host) => (
                      <tr key={host.name} className="row-clickable" onClick={() => props.onOpenHost?.(host.name)}>
                        <td className="cell-strong">
                          {host.name}
                          <span className="cell-sub">{host.group || '未分组'}</span>
                        </td>
                        <td><Pill text={host.online ? '在线' : '离线'} tone={host.online ? 'ok' : 'danger'} /></td>
                        <td><Meter value={host.cpu_percent} label={formatPercent(host.cpu_percent)} /></td>
                        <td><Meter value={host.memory_percent} label={formatPercent(host.memory_percent)} /></td>
                        <td><Meter value={host.disk_percent} label={formatPercent(host.disk_percent)} /></td>
                        <td>
                          {(host.active_alert_count ?? 0) > 0
                            ? <Pill text={String(host.active_alert_count)} tone="warn" />
                            : <span className="cell-muted">—</span>}
                        </td>
                        <td className="cell-muted">{formatTime(host.collected_at)}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
      )}
    </Card>
  </div>
);
}
