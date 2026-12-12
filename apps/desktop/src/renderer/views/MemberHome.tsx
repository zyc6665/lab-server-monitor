/** Member home: only this member's accounts, usage and account issues. */
import { bridge, formatBytes, formatNumber, formatTime } from '../bridge';
import { Card, EmptyRow, ErrorBanner, Loading, Pill, StatCard } from '../components';
import { usePolled } from '../usePoll';

interface MemberAccount {
  state: string;
  issues: string[];
  home_size_bytes: number | null;
  data_size_bytes: number | null;
  username?: string;
}

interface MemberHost {
  name: string;
  address: string | null;
  status: string;
  last_scan_at: string | null;
  last_error: string | null;
  account: MemberAccount;
}

interface MySummaryPayload {
  mode: string;
  member: string;
  member_id: number | null;
  hosts: MemberHost[];
  summary: {
    hosts: number;
    present: number;
    missing: number;
    issues: number;
    host_errors: number;
    home_bytes: number;
    data_bytes: number;
  };
}

const STATE_LABEL: Record<string, string> = {
  present: '正常',
  missing: '缺失',
  error: '异常',
};

/** Account state pill tone. */
function stateTone(state: string, issues: string[]): 'ok' | 'warn' | 'danger' | 'muted' {
  if (state === 'present' && issues.length === 0) return 'ok';
  if (state === 'missing') return 'danger';
  if (state === 'present') return 'warn';
  return 'muted';
}

export function MemberHome(props: {
  identity: { username: string };
  onOpenHost?(name: string): void;
}): React.JSX.Element {
  const { data, error, loading, reload } = usePolled<MySummaryPayload>('/api/my/summary');
  const hosts = data?.hosts ?? [];
  const summary = data?.summary;

  return (
    <div className="home">
      <div className="home-head">
        <div>
          <h1>{data?.member ? `${data.member} 的服务器` : '我的服务器'}</h1>
          <p className="home-sub">账号状态、目录占用与告警 · 每 30 秒刷新</p>
        </div>
        <div className="home-head-actions">
          <button type="button" className="btn-secondary" onClick={reload}>刷新</button>
          <button type="button" className="btn-secondary" onClick={() => void bridge().api.openWebPage('/my')}>
            在网页版打开
          </button>
        </div>
      </div>

      {error ? <ErrorBanner message={error} onRetry={reload} /> : null}

      <div className="stat-grid">
        <StatCard
          label="我的主机"
          value={formatNumber(summary?.hosts)}
          foot={summary ? `正常 ${summary.present} · 缺失 ${summary.missing}` : undefined}
          tone={(summary?.missing ?? 0) > 0 ? 'danger' : 'default'}
        />
        <StatCard
          label="账号异常"
          value={formatNumber(summary?.issues)}
          foot={summary ? `采集失败 ${summary.host_errors} 台` : undefined}
          tone={(summary?.issues ?? 0) > 0 ? 'warn' : 'default'}
        />
        <StatCard label="家目录占用" value={formatBytes(summary?.home_bytes)} />
        <StatCard label="/data 占用" value={formatBytes(summary?.data_bytes)} />
      </div>

      <Card title="账号与占用" hint={`${hosts.length} 台`}>
        {loading && !data ? (
          <Loading />
        ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>主机</th>
                    <th>账号</th>
                    <th>问题</th>
                    <th>家目录</th>
                    <th>/data</th>
                    <th>最后扫描</th>
                  </tr>
                </thead>
                <tbody>
                  {hosts.length === 0 ? (
                    <EmptyRow colSpan={6} text="还没有为你的账号绑定主机，请联系管理员" />
                  ) : (
                    hosts.map((host) => {
                      const issues = host.account.issues ?? [];
                      return (
                        <tr
                          key={host.name}
                          className={props.onOpenHost ? 'row-clickable' : undefined}
                          onClick={props.onOpenHost ? () => props.onOpenHost?.(host.name) : undefined}
                        >
                          <td className="cell-strong">
                            {host.name}
                            <span className="cell-sub">{host.address ?? ''}</span>
                          </td>
                          <td>
                            <Pill
                              text={STATE_LABEL[host.account.state] ?? host.account.state ?? '未知'}
                              tone={stateTone(host.account.state, issues)}
                            />
                          </td>
                          <td className={issues.length > 0 ? 'cell-error' : 'cell-muted'}>
                            {issues.length > 0 ? issues.join('、') : '—'}
                          </td>
                          <td className="cell-muted">{formatBytes(host.account.home_size_bytes)}</td>
                          <td className="cell-muted">{formatBytes(host.account.data_size_bytes)}</td>
                          <td className="cell-muted" title={host.last_error ?? ''}>{formatTime(host.last_scan_at)}</td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
      )}
    </Card>
  </div>
);
}
