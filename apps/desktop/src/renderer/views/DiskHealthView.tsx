/** Fleet disk health: per-host physical drive states, temperatures and issues. */
import { useMemo, useState } from 'react';
import { Card, ErrorBanner, Loading, Pill, StatCard } from '../components';
import { formatTime } from '../bridge';
import { usePolled } from '../usePoll';

interface DiskDrive {
  controller?: string | number | null;
  enclosure?: string | number | null;
  slot?: string | number | null;
  model?: string | null;
  serial?: string | null;
  state?: string | null;
  status?: string | null;
  media_errors?: number | string | null;
  other_errors?: number | string | null;
  predictive_failure?: string | number | null;
  smart_alert?: string | number | null;
  shield_state?: string | null;
  temperature_c?: number | null;
  health?: string | null;
}

interface DiskHost {
  name: string;
  host?: string | null;
  group: string;
  status: string;
  healthy: number;
  warning: number;
  critical: number;
  needs_attention: boolean;
  pd_count: number;
  vd_count: number;
  controller_count: number;
  message?: string | null;
  temperature_max?: number | null;
  collected_at?: string | null;
  drives: DiskDrive[];
}

interface DiskPayload {
  hosts: DiskHost[];
  drives: DiskDrive[];
  totals: { drives: number; healthy: number; warning: number; critical: number };
  temperature_stats?: { samples?: number; max?: number; average?: number; hot?: number } | null;
  has_groups: boolean;
}

/** Chinese label for a disk-health host status. */
export function diskStatusLabel(status: string): string {
  switch (status) {
    case 'ok':
      return '正常';
    case 'warning':
      return '告警';
    case 'critical':
      return '严重';
    case 'error':
      return '采集失败';
    case 'no_storcli':
      return '未安装 storcli';
    default:
      return status || '未知';
  }
}

/** Pill tone for a disk-health host status. */
export function diskStatusTone(status: string): 'ok' | 'warn' | 'danger' | 'muted' {
  if (status === 'ok') return 'ok';
  if (status === 'warning') return 'warn';
  if (status === 'critical' || status === 'error' || status === 'no_storcli') return 'danger';
  return 'muted';
}

/** Chinese label for a single drive health value. */
export function driveHealthLabel(health: string | null | undefined): string {
  switch (health) {
    case 'ok':
      return '正常';
    case 'warning':
      return '告警';
    case 'critical':
      return '严重';
    case 'failed':
      return '故障';
    default:
      return health || '—';
  }
}

export function DiskHealthView(): React.JSX.Element {
  const { data, error, loading, reload } = usePolled<DiskPayload>('/api/disk-health/summary', 60_000);
  const [onlyIssues, setOnlyIssues] = useState(false);
  const [query, setQuery] = useState('');

  const hosts = useMemo(() => {
    const list = data?.hosts ?? [];
    const needle = query.trim().toLowerCase();
    return list.filter((host) => {
      if (onlyIssues && !host.needs_attention) return false;
      if (!needle) return true;
      const haystack = [host.name, host.group, ...host.drives.map((drive) => String(drive.model ?? ''))]
        .join(' ')
        .toLowerCase();
      return haystack.includes(needle);
    });
  }, [data, onlyIssues, query]);

  if (loading && !data) return <Loading text="正在读取磁盘健康…" />;
  if (error && !data) return <ErrorBanner message={error} onRetry={reload} />;
  if (!data) return <Loading />;

  const totals = data.totals;
  const share = (count: number) => totals.drives > 0 ? count * 100 / totals.drives : null;
  const temp = data.temperature_stats;
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>磁盘健康</h1>
          <p className="page-sub">按 storcli 最近一次采集结果汇总，告警盘与严重盘会单独标出。</p>
        </div>
      </header>

      {error ? <ErrorBanner message={error} onRetry={reload} /> : null}

      <div className="stat-grid">
        <StatCard label="物理盘总数" value={String(totals.drives)} />
        <StatCard label="健康盘" value={String(totals.healthy)} percent={share(totals.healthy)} tone="ok" />
        <StatCard label="告警盘" value={String(totals.warning)} percent={share(totals.warning)} tone={totals.warning > 0 ? 'warn' : 'default'} />
        <StatCard label="严重盘" value={String(totals.critical)} percent={share(totals.critical)} tone={totals.critical > 0 ? 'danger' : 'default'} />
      </div>

      <Card
        title="按主机查看物理盘"
        hint={`共 ${data.hosts.length} 台 · ${totals.drives} 块盘${temp?.samples ? ` · 最高 ${temp.max} °C / 平均 ${temp.average} °C` : ''}`}
        action={
          <div className="filter-fields">
            <input
              type="search"
              className="text-input"
              placeholder="搜索主机、分组或型号"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            <label className="check-inline">
              <input type="checkbox" checked={onlyIssues} onChange={(event) => setOnlyIssues(event.target.checked)} />
              只看异常
            </label>
          </div>
        }
      >
        {data.hosts.length === 0 ? (
          <p className="empty">还没有磁盘健康快照，等待下一次定时采集。</p>
        ) : (
          hosts.map((host) => (
            <details key={host.name} className="disk-host" data-tone={diskStatusTone(host.status)} open={host.needs_attention}>
              <summary className="disk-host-head">
                <span className="disk-host-name">{host.name}</span>
                <span className="muted small">{host.group}{host.host ? ` · ${host.host}` : ''}</span>
                <Pill text={diskStatusLabel(host.status)} tone={diskStatusTone(host.status)} />
                <span className="muted small">
                  {host.healthy} 正常 / {host.warning} 告警 / {host.critical} 严重
                  {host.temperature_max !== null && host.temperature_max !== undefined ? ` · 最高 ${host.temperature_max} °C` : ''}
                </span>
                <span className="muted small">{formatTime(host.collected_at)}</span>
              </summary>
              {host.message ? <p className="cell-note">{host.message}</p> : null}
              {host.drives.length === 0 ? (
                <p className="empty">没有盘位明细。</p>
              ) : (
                <div className="table-scroll">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>盘位</th><th>健康</th><th className="num">温度</th><th>型号 / 序列号</th><th>状态</th>
                        <th className="num">介质错误</th><th className="num">其他错误</th><th>Predictive</th>
                        <th>SMART</th>
                      </tr>
                    </thead>
                    <tbody>
                      {host.drives.map((drive, index) => (
                        <tr key={`${drive.controller}-${drive.enclosure}-${drive.slot}-${index}`}>
                          <td className="mono">Slot {drive.slot ?? '—'}<span className="cell-sub">控制器 {drive.controller ?? '—'}</span></td>
                          <td><Pill text={driveHealthLabel(drive.health)} tone={drive.health === 'failed' ? 'danger' : diskStatusTone(drive.health ?? '')} /></td>
                          <td className="num">{drive.temperature_c == null ? '—' : `${drive.temperature_c} °C`}</td>
                          <td>{drive.model ?? '—'}<span className="cell-sub mono">{drive.serial ?? '—'}</span></td>
                          <td>{String(drive.state ?? drive.status ?? '—')}</td>
                          <td className="num">{String(drive.media_errors ?? '—')}</td>
                          <td className="num">{String(drive.other_errors ?? '—')}</td>
                          <td>{String(drive.predictive_failure ?? '—')}</td>
                          <td>{String(drive.smart_alert ?? '—')}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </details>
          ))
        )}
        {data.hosts.length > 0 && hosts.length === 0 ? <p className="empty">当前筛选没有匹配的主机。</p> : null}
      </Card>
    </div>
  );
}
