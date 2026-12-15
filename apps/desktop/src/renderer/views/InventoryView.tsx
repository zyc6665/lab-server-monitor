/** Hardware inventory: GPU models, drivers and drift between collections. */
import { Card, ErrorBanner, Loading, StatCard } from '../components';
import { formatTime } from '../bridge';
import { usePolled } from '../usePoll';

interface InventoryItem {
  kind: string;
  name: string;
  version?: string | null;
  detail?: string | null;
}

interface InventoryChange {
  name: string;
  change: 'added' | 'removed' | string;
  from?: string | null;
  to?: string | null;
}

interface InventoryHost {
  host_name: string;
  collected_at?: string | null;
  changes?: InventoryChange[];
  items: InventoryItem[];
}

interface InventoryPayload {
  hosts: InventoryHost[];
}

/** Human wording for one inventory drift entry. */
export function changeLabel(change: InventoryChange): string {
  if (change.change === 'added') return `${change.name} 新增`;
  if (change.change === 'removed') return `${change.name} 移除`;
  return `${change.name} ${change.from || '—'} → ${change.to || '—'}`;
}

export function InventoryView(): React.JSX.Element {
  const { data, error, loading, reload } = usePolled<InventoryPayload>('/api/inventory', 5 * 60_000);

  if (loading && !data) return <Loading text="正在读取资产清单…" />;
  if (error && !data) return <ErrorBanner message={error} onRetry={reload} />;
  if (!data) return <Loading />;

  const hosts = data.hosts ?? [];
  const items = hosts.reduce((sum, host) => sum + host.items.length, 0);
  const changes = hosts.reduce((sum, host) => sum + (host.changes?.length ?? 0), 0);

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>资产清单</h1>
          <p className="page-sub">GPU 型号与驱动版本快照，自动对比上一次采集的变化。</p>
        </div>
      </header>

      {error ? <ErrorBanner message={error} onRetry={reload} /> : null}
      <div className="stat-grid">
        <StatCard label="盘点主机" value={String(hosts.length)} />
        <StatCard label="资产条目" value={String(items)} />
        <StatCard label="有变化的主机" value={String(hosts.filter(host => host.changes?.length).length)} tone={changes ? 'warn' : 'default'} />
        <StatCard label="变动条目" value={String(changes)} tone={changes ? 'warn' : 'default'} />
      </div>

      {hosts.length === 0 ? (
        <Card title="硬件清单" hint="0 台主机">
          <p className="empty">还没有资产快照，等待下一次定时采集。</p>
        </Card>
      ) : (
        hosts.map((host) => (
          <Card key={host.host_name} title={host.host_name} hint={host.collected_at ? `采集于 ${formatTime(host.collected_at)}` : '无快照'}>
            {host.changes && host.changes.length > 0 ? (
              <p className="inventory-drift">变化 {host.changes.length} 项：{host.changes.map(changeLabel).join('；')}</p>
            ) : null}
            <div className="table-scroll">
              <table className="data-table">
                <thead><tr><th>类型</th><th>名称</th><th>版本 / 驱动</th><th>备注</th></tr></thead>
                <tbody>
                  {host.items.map((item, index) => (
                    <tr key={`${item.kind}-${item.name}-${index}`}>
                      <td>{item.kind}</td>
                      <td>{item.name}</td>
                      <td>{item.version || '—'}</td>
                      <td className="muted small">{item.detail || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        ))
      )}
    </div>
  );
}
