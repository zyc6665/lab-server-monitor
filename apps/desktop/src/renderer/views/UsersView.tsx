/**
 * Server accounts across the fleet: who exists on which host, how much space
 * their home and /data take, and what the last scan complained about.
 *
 * Administrators can also provision accounts here: the dialog previews the
 * server-built plan and confirms by typing the account name.
 */
import { useMemo, useState } from 'react';
import type { UsageScanState, UserAccountRow, UsersResponse } from '../api-types';
import { formatBytes, formatNumber, formatTime, postJson } from '../bridge';
import { Card, EmptyRow, ErrorBanner, Loading, Pill, StatCard } from '../components';
import { usePolled } from '../usePoll';
import { AccountAdminDialog } from './AccountAdminDialog';
import { hostWritable, type UserOperation } from '../users-admin';

interface RefreshStatus {
  running?: boolean;
  hosts_done?: number;
  hosts_total?: number;
  accounts_done?: number;
  accounts_total?: number;
  current_host?: string | null;
  current_account?: string | null;
  started_at?: string | null;
}

/** `2.0 GB`, or an em dash when the scan could not read the directory. */
export function sizeLabel(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  return formatBytes(value);
}

export function accountStateLabel(state: string | null | undefined): {
  text: string;
  tone: 'ok' | 'warn' | 'danger' | 'muted';
} {
  if (state === 'missing') return { text: '已消失', tone: 'danger' };
  if (state === 'present') return { text: '正常', tone: 'ok' };
  return { text: state ?? '—', tone: 'muted' };
}

function scanSummary(scan: UsageScanState | RefreshStatus | null | undefined): string | null {
  if (!scan || scan.running !== true) return null;
  const done = scan.accounts_total ? `${scan.accounts_done ?? 0}/${scan.accounts_total}` : `${scan.hosts_done ?? 0}/${scan.hosts_total ?? 0}`;
  const where = scan.current_host ? ` · ${scan.current_host}${scan.current_account ? `/${scan.current_account}` : ''}` : '';
  return `正在扫描占用统计 ${done}${where}`;
}

export function UsersView(props: { canRefresh: boolean; canWrite?: boolean }): React.JSX.Element {
  const { data, error, loading, reload } = usePolled<UsersResponse>('/api/users', 30_000);
  const scan = usePolled<RefreshStatus>('/api/users/refresh-status', 4_000, props.canRefresh);
  const [host, setHost] = useState('');
  const [state, setState] = useState('all');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<UserAccountRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [admin, setAdmin] = useState<{ host: string; account: string; operation: UserOperation } | null>(null);

  const accounts = useMemo(() => data?.accounts ?? [], [data]);
  const hosts = useMemo(() => data?.hosts ?? [], [data]);
  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return accounts.filter((row) => {
      if (host !== '' && row.host_name !== host) return false;
      if (state !== 'all' && (row.state ?? '') !== state) return false;
      if (needle === '') return true;
      return [row.username, row.gecos ?? '', row.home ?? '', row.primary_group ?? '']
        .some((value) => value.toLowerCase().includes(needle));
    });
  }, [accounts, host, query, state]);

  const summary = data?.summary ?? {};
  const running = scan.data?.running === true || data?.usage_scan?.running === true;
  const progress = scanSummary(scan.data) ?? scanSummary(data?.usage_scan);

  async function refresh(forceUsage: boolean): Promise<void> {
    setBusy(true);
    setNotice(null);
    try {
      await postJson('/api/users/refresh', forceUsage ? { usage: true } : {});
      setNotice(forceUsage ? '已触发刷新，正在重新统计目录占用…' : '已触发刷新，正在重新扫描账号…');
      reload();
      scan.reload();
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : '触发刷新失败');
    } finally {
      setBusy(false);
    }
  }

  if (loading && data === null) return <Loading text="正在加载账号清单…" />;
  if (error !== null && data === null) return <ErrorBanner message={error} onRetry={reload} />;

  return (
    <section className="home">
      <header className="home-head">
        <div>
          <h1>用户账号</h1>
          <p className="home-sub">
            {hosts.filter((row) => row.monitored !== false).length} 台主机纳管 · 最后扫描
            {' '}
            {formatTime(hosts.map((row) => row.last_scan_at ?? '').filter(Boolean).sort().at(-1) ?? null)}
          </p>
        </div>
        <div className="home-head-actions">
          {running ? <Pill text="扫描中" tone="warn" /> : null}
          {props.canWrite ? (
            <button
              type="button"
              className="btn-primary"
              disabled={(data?.hosts ?? []).every((row) => !hostWritable(row, data?.write_enabled))}
              title="新建账号，或对已有账号重置密码 / 停用 / 恢复"
              onClick={() => setAdmin({ host: '', account: '', operation: 'create' })}
            >
              开通账号
            </button>
          ) : null}
          {props.canRefresh ? (
            <>
              <button
                type="button"
                className="btn-secondary"
                disabled={busy || running}
                onClick={() => void refresh(false)}
              >
                重新扫描
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={busy || running}
                title="重新统计家目录与 /data 占用，较慢"
                onClick={() => void refresh(true)}
              >
                刷新占用
              </button>
            </>
          ) : null}
        </div>
      </header>

      {notice ? <p className="home-sub">{notice}</p> : null}
      {progress ? <p className="home-sub">{progress}</p> : null}
      {data?.usage_hint ? <p className="home-sub">{data.usage_hint}</p> : null}

      <div className="stat-grid">
        <StatCard label="账号总数" value={formatNumber(summary.total)} foot={`${formatNumber(summary.present)} 正常 · ${formatNumber(summary.missing)} 已消失`} tone={(summary.missing ?? 0) > 0 ? 'warn' : 'default'} />
        <StatCard label="目录异常" value={formatNumber(summary.directory_issues)} foot="家目录缺失或不可读" tone={(summary.directory_issues ?? 0) > 0 ? 'warn' : 'default'} />
        <StatCard label="docker 组缺失" value={formatNumber(summary.docker_issues)} foot="无法使用容器" tone={(summary.docker_issues ?? 0) > 0 ? 'warn' : 'default'} />
        <StatCard label="家目录占用" value={sizeLabel(summary.home_bytes)} foot={`/data ${sizeLabel(summary.data_bytes)}`} />
      </div>

      <Card
        title="账号清单"
        hint={`${rows.length} / ${accounts.length} 条`}
        action={
          <div className="filter-fields">
            <select value={host} onChange={(event) => setHost(event.target.value)} aria-label="按主机筛选">
              <option value="">全部主机</option>
              {hosts.map((row) => (
                <option key={row.name} value={row.name}>{row.name}</option>
              ))}
            </select>
            <select value={state} onChange={(event) => setState(event.target.value)} aria-label="按状态筛选">
              <option value="all">全部状态</option>
              <option value="present">正常</option>
              <option value="missing">已消失</option>
            </select>
            <input
              type="search"
              value={query}
              placeholder="搜索账号 / 姓名 / 目录"
              aria-label="搜索账号"
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
        }
      >
        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th>主机</th>
                <th>账号</th>
                <th>UID</th>
                <th>权限</th>
                <th>家目录</th>
                <th>/data</th>
                <th>GPU 显存</th>
                <th>状态</th>
                <th>采集时间</th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? <EmptyRow colSpan={9} text="没有符合条件的账号" /> : null}
              {rows.map((row) => {
                const tone = accountStateLabel(row.state);
                return (
                  <tr
                    key={`${row.host_name}:${row.username}`}
                    className="row-clickable"
                    onClick={() => setSelected(row)}
                  >
                    <td>{row.host_name}</td>
                    <td>
                      {row.username}
                      {row.gecos ? <span className="cell-note">{row.gecos}</span> : null}
                    </td>
                    <td className="cell-muted">{formatNumber(row.uid)}</td>
                    <td>
                      {row.in_sudo ? <Pill text="sudo" tone="warn" /> : null}
                      {row.in_docker ? <Pill text="docker" tone="muted" /> : null}
                      {!row.in_sudo && !row.in_docker ? <span className="cell-muted">—</span> : null}
                    </td>
                    <td>
                      {row.home_exists ? sizeLabel(row.home_size_bytes) : <Pill text="缺失" tone="danger" />}
                      {row.usage_stale ? <span className="cell-note">统计已过期</span> : null}
                    </td>
                    <td className="cell-muted">{row.data_exists ? sizeLabel(row.data_size_bytes) : '—'}</td>
                    <td className="cell-muted">
                      {row.gpu_memory_mb ? `${formatNumber(row.gpu_memory_mb)} MB` : '—'}
                    </td>
                    <td><Pill text={tone.text} tone={tone.tone} /></td>
                    <td className="cell-muted">{row.collected_at ?? '未采集'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>

      {selected ? (
        <AccountDialog
          row={selected}
          canWrite={props.canWrite === true}
          onClose={() => setSelected(null)}
          onOperate={(operation) => {
            setAdmin({ host: selected.host_name, account: selected.username, operation });
          }}
        />
      ) : null}

      {admin ? (
        <AccountAdminDialog
          hosts={data?.hosts ?? []}
          writeEnabled={data?.write_enabled === true}
          initialHost={admin.host === '' ? undefined : admin.host}
          initialAccount={admin.account}
          initialOperation={admin.operation}
          onClose={() => setAdmin(null)}
          onDone={(message) => {
            setNotice(message);
            reload();
          }}
        />
      ) : null}
    </section>
  );
}

function AccountDialog(props: {
  row: UserAccountRow;
  canWrite: boolean;
  onClose(): void;
  onOperate(operation: UserOperation): void;
}): React.JSX.Element {
  const row = props.row;
  const issues = row.issues ?? [];
  return (
    <div className="modal-backdrop" role="dialog" aria-label={`${row.username} 的账号详情`}>
      <div className="modal">
        <div className="modal-head">
          <h2>{row.username} <span className="cell-muted">@{row.host_name}</span></h2>
          <button type="button" className="btn-link" onClick={props.onClose}>关闭</button>
        </div>
        <div className="settings-note">
          家目录 {row.home ?? '—'}（{row.home_owner ?? '—'}:{row.home_group ?? '—'}，{row.home_mode ?? '—'}）
          <br />
          /data {row.data_exists ? `${row.data_owner ?? '—'}:${row.data_group ?? '—'}，${row.data_mode ?? '—'}` : '不存在'}
          <br />
          组 {row.groups && row.groups.length > 0 ? row.groups.join('、') : '—'} · shell {row.shell ?? '—'}
        </div>
        <dl className="kv">
          <dt>家目录占用</dt><dd>{sizeLabel(row.home_size_bytes)}</dd>
          <dt>/data 占用</dt><dd>{row.data_exists ? sizeLabel(row.data_size_bytes) : '未开通'}</dd>
          <dt>GPU 显存</dt><dd>{row.gpu_memory_mb ? `${formatNumber(row.gpu_memory_mb)} MB` : '—'}</dd>
          <dt>GPU 进程</dt><dd>{formatNumber(row.gpu_process_count ?? 0)}</dd>

        </dl>
        <div className="dialog-subtitle">检查项</div>
        {issues.length === 0 ? (
          <p className="settings-note">没有发现异常。</p>
        ) : (
          <ul className="issue-list">
            {issues.map((issue) => (
              <li key={issue}>{issue}</li>
            ))}
          </ul>
        )}
        {props.canWrite ? (
          <div className="modal-actions">
            <button type="button" className="btn-secondary" onClick={() => props.onOperate('reset')}>
              重置密码
            </button>
            {row.state === 'present' ? (
              <button type="button" className="btn-secondary" onClick={() => props.onOperate('disable')}>
                停用账号
              </button>
            ) : (
              <button type="button" className="btn-secondary" onClick={() => props.onOperate('enable')}>
                恢复账号
              </button>
            )}
            <button type="button" className="btn-secondary" onClick={() => props.onOperate('docker')}>
              加入 docker 组
            </button>
            <button type="button" className="btn-secondary" onClick={() => props.onOperate('data')}>
              开通 /data 目录
            </button>
          </div>
        ) : null}
        <p className="settings-note">
          账号采集于 {row.collected_at ?? '—'}
          {row.usage_collected_at ? `，占用统计于 ${row.usage_collected_at}` : ''}
          {row.usage_hint ? `。${row.usage_hint}` : '。'}
        </p>
      </div>
    </div>
  );
}
