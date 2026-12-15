/**
 * Host list: one row per server with the load picture and the alert count.
 *
 * Self-scoped members read `/api/my/hosts` (their own servers); everyone else
 * reads the fleet-wide `/api/overview`.
 */
import { useMemo, useState } from 'react';
import { formatPercent, formatTime, postJson } from '../bridge';
import type { HostsResponse } from '../api-types';
import { Card, EmptyRow, ErrorBanner, Loading, Meter, Pill, StatCard } from '../components';
import { usePolled } from '../usePoll';
import { averageLoad } from './wall-data';

export function HostsView(props: {
  canManage: boolean;
  onOpenHost(name: string): void;
}): React.JSX.Element {
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState<'all' | 'online' | 'offline' | 'alert'>('all');
  const path = useMemo(() => (props.canManage ? '/api/overview' : '/api/my/hosts'), [props.canManage]);
  const { data, error, loading, reload } = usePolled<HostsResponse>(path, 30_000);

  async function collectAll(): Promise<void> {
    setBusy(true);
    try {
      await postJson('/api/settings/hosts/collect');
      setNotice('已提交全部主机采集，稍后刷新查看结果');
      reload();
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : '提交采集失败');
    } finally {
      setBusy(false);
    }
  }

  const rows = data?.hosts ?? [];
  const groups = {
    all: rows,
    online: rows.filter(row => row.online),
    offline: rows.filter(row => !row.online),
    alert: rows.filter(row => row.active_alert_count),
  };
  const visible = groups[filter];

  return (
    <div className="home ll-hosts-page">
      <div className="home-head">
        <div>
          <h1>{props.canManage ? '主机' : '我的服务器'}</h1>
          <p className="home-sub">
            在线主机均值 · CPU {formatPercent(averageLoad(rows, 'cpu_percent'))} · 内存 {formatPercent(averageLoad(rows, 'memory_percent'))}
            {notice ? ` ｜ ${notice}` : ''}
          </p>
        </div>
        <div className="home-head-actions">
          {props.canManage ? (
            <button type="button" className="btn-primary" disabled={busy} onClick={() => void collectAll()}>
              {busy ? '提交中…' : '采集全部'}
            </button>
          ) : null}
          <button type="button" className="btn-secondary" onClick={reload}>刷新</button>
        </div>
      </div>

      {error ? <ErrorBanner message={error} onRetry={reload} /> : null}

      {data && <div className="stat-grid" role="group" aria-label="主机状态筛选">
        <StatCard label="全部主机" value={String(rows.length)} actionLabel="显示全部主机"
          selected={filter === 'all'} onClick={() => setFilter('all')} />
        <StatCard label="在线" value={String(groups.online.length)} actionLabel="仅看在线主机" tone="ok"
          selected={filter === 'online'} onClick={() => setFilter('online')} />
        <StatCard label="离线" value={String(groups.offline.length)} actionLabel="仅看离线主机" tone={groups.offline.length ? 'danger' : 'default'}
          selected={filter === 'offline'} onClick={() => setFilter('offline')} />
        <StatCard label="有活动告警" value={String(groups.alert.length)} actionLabel="仅看有告警主机" tone={groups.alert.length ? 'warn' : 'default'}
          selected={filter === 'alert'} onClick={() => setFilter('alert')} />
      </div>}

      <Card title="主机列表" hint={`显示 ${visible.length} / ${rows.length} 台`}>
        {loading && !data ? (
          <Loading />
        ) : (
          <div className="table-scroll">
            <table className="data-table ll-fleet">
              <thead>
                <tr>
                  <th>主机</th>
                  <th>状态</th>
                  <th>CPU</th>
                  <th>内存</th>
                  <th>磁盘</th>
                  <th>GPU 显存</th>
                  <th>登录</th>
                  <th>告警</th>
                  <th>最后采集</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {visible.length === 0 ? (
                  <EmptyRow colSpan={10} text={rows.length ? '当前筛选没有匹配的主机' : '没有可见的主机'} />
                ) : (
                  visible.map((row) => (
                    <tr key={row.name} className="row-clickable" onClick={() => props.onOpenHost(row.name)}>
                      <td>
                        <button type="button" className="cell-strong ll-host-link" aria-label={'查看主机 ' + row.name}>{row.name}</button>
                        <span className="cell-sub">
                          {[row.host, row.group, row.owner].filter((part) => Boolean(part)).join(' · ') || '—'}
                        </span>
                      </td>
                      <td>
                        <Pill text={row.online ? '在线' : '离线'} tone={row.online ? 'ok' : 'danger'} />
                      </td>
                      <td><Meter value={row.online ? row.cpu_percent : null} /></td>
                      <td><Meter value={row.online ? row.memory_percent : null} /></td>
                      <td><Meter value={row.online ? row.disk_percent : null} /></td>
                      <td><Meter value={row.online ? row.gpu_memory_percent : null} /></td>
                      <td className="cell-muted">{row.online ? `${row.logged_in_user_count ?? 0} 人` : '—'}</td>
                      <td className="cell-muted">
                        {row.active_alert_count ? (
                          <Pill text={String(row.active_alert_count)} tone="warn" />
                        ) : (
                          <span className="cell-muted">0</span>
                        )}
                      </td>
                      <td className="cell-muted">{formatTime(row.collected_at)}</td>
                      <td className="cell-actions">›</td>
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
