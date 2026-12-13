/** Operator home: fleet health at a glance, without admin-only work queues. */
import { Bell, RefreshCw, Server, WifiOff } from 'lucide-react';
import type { Identity } from '../../shared/types';
import { formatNumber, formatTime } from '../bridge';
import { LaunchProgress } from './LoginView';
import { ErrorBanner } from '../components';
import { usePolled } from '../usePoll';
import {
  DashBadge,
  DashEmpty,
  DashPanel,
  DashRow,
  DashSection,
  DashStat,
  MiniMeter,
  type DashTone,
} from './DashboardParts';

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

const MAX_ATTENTION = 6;

export function OperatorHome(props: {
  identity: Identity;
  onNavigate?(screen: 'alerts' | 'hosts'): void;
  onOpenHost?(name: string): void;
}): React.JSX.Element {
  const { data, error, loading, reload } = usePolled<OverviewPayload>('/api/overview');
  const hosts = data?.hosts ?? [];
  const summary = data?.summary;

  const offlineHosts = hosts.filter((host) => !host.online);
  const alertHosts = hosts.filter((host) => (host.active_alert_count ?? 0) > 0 && host.online);

  const openHost = (name: string): void => props.onOpenHost?.(name);

  if (!data) return error
    ? <ErrorBanner message={error} onRetry={reload} />
    : <div className="ll-content"><LaunchProgress message="正在同步工作台…" /></div>;

  return (
    <div className="ll-dash">
      <header className="ll-dash-head">
        <div>
          <h1>集群状态</h1>
          <p className="ll-dash-sub">主机与告警 · 每 30 秒刷新</p>
        </div>
        <div className="ll-dash-actions">
          <button type="button" className="ll-dash-btn primary" onClick={reload}>
            <RefreshCw size={15} strokeWidth={2} />
            刷新
          </button>
        </div>
      </header>

      {error ? <ErrorBanner message={error} onRetry={reload} /> : null}

      <div className="ll-dash-stats">
        <DashStat
          icon={Server}
          label="在线主机"
          value={formatNumber(summary?.online)}
          foot={`共 ${formatNumber(hosts.length)} 台`}
          tone="ok"
          onClick={() => props.onNavigate?.('hosts')}
        />
        <DashStat
          icon={WifiOff}
          label="离线主机"
          value={formatNumber(summary?.offline)}
          foot={(summary?.offline ?? 0) > 0 ? '需要检查连通性' : '全部在线'}
          tone={(summary?.offline ?? 0) > 0 ? 'danger' : 'ok'}
          onClick={() => props.onNavigate?.('hosts')}
        />
        <DashStat
          icon={Bell}
          label="活动告警"
          value={formatNumber(summary?.active_alerts)}
          foot={`${hosts.filter((host) => (host.active_alert_count ?? 0) > 0).length} 台主机受影响`}
          tone={(summary?.active_alerts ?? 0) > 0 ? 'warn' : 'ok'}
          onClick={() => props.onNavigate?.('alerts')}
        />
      </div>

      <DashSection
        title="需要关注"
        hint={!loading && data ? `${offlineHosts.length} 台离线 · ${alertHosts.length} 台告警` : undefined}
        action={
          <button type="button" className="ll-dash-link" onClick={() => props.onNavigate?.('alerts')}>
            查看全部
          </button>
        }
      >
        <DashPanel>
          {offlineHosts.length === 0 && alertHosts.length === 0 ? (
            <DashEmpty text="所有主机在线且没有活动告警" />
          ) : (
            <>
              {offlineHosts.slice(0, MAX_ATTENTION).map((host) => (
                <DashRow
                  key={`off-${host.name}`}
                  icon={WifiOff}
                  tone="danger"
                  title={host.name}
                  subtitle={`离线 · 最后采集 ${formatTime(host.collected_at)}`}
                  meta={<DashBadge text="离线" tone="danger" />}
                  onClick={props.onOpenHost ? () => openHost(host.name) : undefined}
                />
              ))}
              {alertHosts.slice(0, MAX_ATTENTION).map((host) => (
                <DashRow
                  key={`alert-${host.name}`}
                  icon={Bell}
                  tone="warn"
                  title={host.name}
                  subtitle={`${host.group || '未分组'} · ${host.active_alert_count} 条活动告警`}
                  meta={<DashBadge text={String(host.active_alert_count)} tone="warn" />}
                  onClick={props.onOpenHost ? () => openHost(host.name) : undefined}
                />
              ))}
            </>
          )}
        </DashPanel>
      </DashSection>

      <DashSection
        title="主机"
        hint={`${hosts.length} 台`}
        action={
          <button type="button" className="ll-dash-link" onClick={() => props.onNavigate?.('hosts')}>
            查看全部
          </button>
        }
      >
        <DashPanel>
          {hosts.length === 0 ? (
            <DashEmpty text="还没有主机，请联系管理员添加" tone="muted" icon={Server} />
          ) : (
            hosts.map((host) => {
              const tone: DashTone = host.online ? 'ok' : 'danger';
              const alerts = host.active_alert_count ?? 0;
              return (
                <DashRow
                  key={host.name}
                  icon={Server}
                  tone={tone}
                  title={host.name}
                  subtitle={`${host.group || '未分组'}${alerts > 0 ? ` · ${alerts} 条告警` : ''} · ${formatTime(host.collected_at)}`}
                  meta={
                    <span className="ll-dash-minis">
                      <MiniMeter label="CPU" value={host.cpu_percent} />
                      <MiniMeter label="内存" value={host.memory_percent} />
                      <MiniMeter label="磁盘" value={host.disk_percent} />
                    </span>
                  }
                  onClick={props.onOpenHost ? () => openHost(host.name) : undefined}
                />
              );
            })
          )}
        </DashPanel>
      </DashSection>
    </div>
  );
}
