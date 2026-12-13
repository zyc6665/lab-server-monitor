/**
 * Host list: one row per server with the load picture and the alert count.
 *
 * Self-scoped members read `/api/my/hosts` (their own servers); everyone else
 * reads the fleet-wide `/api/overview`.
 */
import { useMemo, useState } from 'react';
import { formatPercent, formatTime, postJson } from '../bridge';
import type { HostsResponse } from '../api-types';
import { Card, EmptyRow, ErrorBanner, Loading, Meter, Pill } from '../components';
import { usePolled } from '../usePoll';

export function HostsView(props: {
  canManage: boolean;
  onOpenHost(name: string): void;
}): React.JSX.Element {
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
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
  const summary = data?.summary ?? {};

  return (
    <div className="home ll-hosts-page">
      <div className="home-head">
        <div>
          <h1>{props.canManage ? '主机' : '我的服务器'}</h1>
          <p className="home-sub">
            在线 {summary.online ?? 0} · 离线 {summary.offline ?? 0} · 活动告警 {summary.active_alerts ?? 0}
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

      <Card title="主机列表" hint={`${rows.length} 台`}>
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
                {rows.length === 0 ? (
                  <EmptyRow colSpan={10} text="没有可见的主机" />
                ) : (
                  rows.map((row) => (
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
                      <td><Meter value={row.cpu_percent ?? null} /></td>
                      <td><Meter value={row.memory_percent ?? null} /></td>
                      <td><Meter value={row.disk_percent ?? null} /></td>
                      <td><Meter value={row.gpu_memory_percent ?? null} /></td>
                      <td className="cell-muted">{row.logged_in_user_count ?? 0} 人</td>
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

      {props.canManage ? (
        <p className="home-sub">
          平均 CPU {formatPercent(average(rows.map((row) => row.cpu_percent)))} · 平均内存{' '}
          {formatPercent(average(rows.map((row) => row.memory_percent)))}
        </p>
      ) : null}
    </div>
  );
}

/** Mean of the finite values, or null when there is nothing to average. */
function average(values: Array<number | null>): number | null {
  const finite = values.filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  if (finite.length === 0) return null;
  return finite.reduce((sum, value) => sum + value, 0) / finite.length;
}
