/**
 * Server accounts across the fleet: who exists on which host, how much space
 * their home and /data take, and what the last scan complained about.
 *
 * Administrators can also provision accounts here: the dialog previews the
 * server-built plan and confirms by typing the account name.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ContainersResponse, UsageScanState, UserAccountRow, UsersResponse } from '../api-types';
import { fetchJson, formatBytes, formatNumber, formatTime, postJson } from '../bridge';
import { Card, EmptyRow, ErrorBanner, Loading, Pill, StatCard } from '../components';
import { usePolled } from '../usePoll';
import { AccountAdminDialog } from './AccountAdminDialog';
import { hostWritable, type UserOperation } from '../users-admin';
import { ContainerBindings, ContainerClaimsReview } from './ContainerBindings';

import { ScanProgress } from './MonitoringProgress';

/** `2.0 GB`, or an em dash when the scan could not read the directory. */
export function sizeLabel(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  return formatBytes(value);
}

/** Compact home + /data line for the account table (one column instead of two). */
export function storageLabel(row: Pick<UserAccountRow,
  'home_exists' | 'home_size_bytes' | 'data_exists' | 'data_size_bytes'>): string {
  const home = row.home_exists ? sizeLabel(row.home_size_bytes) : '缺失';
  const data = row.data_exists ? sizeLabel(row.data_size_bytes) : '—';
  return `家 ${home} · /data ${data}`;
}

export function accountStateLabel(state: string | null | undefined): {
  text: string;
  tone: 'ok' | 'warn' | 'danger' | 'muted';
} {
  if (state === 'missing') return { text: '已消失', tone: 'danger' };
  if (state === 'present') return { text: '正常', tone: 'ok' };
  return { text: state ?? '—', tone: 'muted' };
}

const PAGE_SIZE = 12;

function hasDirectoryIssue(row: UserAccountRow): boolean {
  return row.issues?.some((issue) => ['home', 'data', 'owner'].includes(issue)) ?? false;
}

function matchesAccount(row: UserAccountRow, state: string, query: string): boolean {
  if (state === 'directory') {
    if (!hasDirectoryIssue(row)) return false;
  } else if (state === 'docker') {
    if (!row.issues?.includes('docker')) return false;
  } else if (state !== 'all' && row.state !== state) return false;
  const needle = query.trim().toLowerCase();
  return !needle || [row.host_name, row.username, row.gecos, row.home, row.primary_group, row.uid]
    .some((value) => String(value ?? '').toLowerCase().includes(needle));
}

type UsersTab = 'accounts' | 'containers' | 'claims';

export function UsersView(props: {
  canRefresh: boolean; canWrite?: boolean;
  containerFocus?: { host: string; ref: string } | null;
  onConsumedContainerFocus?(): void;
}): React.JSX.Element {
  const { data, error, loading, reload } = usePolled<UsersResponse>('/api/users', 30_000);
  const scan = usePolled<UsageScanState>('/api/users/refresh-status', 4_000, props.canRefresh);
  const [tab, setTab] = useState<UsersTab>('accounts');
  const [selectedHost, setSelectedHost] = useState<string | null>(null);
  const [page, setPage] = useState(0);
  const [state, setState] = useState('all');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<UserAccountRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [admin, setAdmin] = useState<{ host: string; account: string; operation: UserOperation } | null>(null);
  const [containerIndex, setContainerIndex] = useState<Record<string, ContainersResponse>>({});
  const [countsVersion, setCountsVersion] = useState(0);

  // A deep link from the GPU matrix opens the container tab on that host, but
  // only for administrators — operators must never request /api/containers.
  useEffect(() => {
    if (props.containerFocus && props.canWrite) setTab('containers');
  }, [props.containerFocus, props.canWrite]);

  // Container counts per account are fetched once per host while the accounts
  // tab is open, so the row can show "容器 N" without blocking the list.
  // Operators have no container read permission, so skip the request entirely.
  useEffect(() => {
    if (tab !== 'accounts' || !props.canWrite) return;
    const names = (data?.hosts ?? []).map(host => host.name);
    if (!names.length) return;
    let current = true;
    Promise.all(names.map(name => fetchJson<ContainersResponse>(`/api/containers?host=${encodeURIComponent(name)}`)
      .then(payload => [name, payload] as const)
      .catch(() => null)))
      .then(entries => {
        if (!current) return;
        const next: Record<string, ContainersResponse> = {};
        for (const entry of entries) if (entry) next[entry[0]] = entry[1];
        setContainerIndex(next);
      });
    return () => { current = false; };
  }, [tab, data, props.canWrite, countsVersion]);

  const accounts = useMemo(() => data?.accounts ?? [], [data]);
  const hosts = useMemo(() => data?.hosts ?? [], [data]);
  const filtered = useMemo(() => accounts.filter((row) => matchesAccount(row, state, query)), [accounts, query, state]);
  const counts = new Map(hosts.map((row) => [row.name, 0]));
  for (const row of filtered) counts.set(row.host_name, (counts.get(row.host_name) ?? 0) + 1);
  const hostChoices: [string, number][] = [['', filtered.length], ...counts];
  const firstHost = accounts[0]?.host_name ?? '';
  const host = selectedHost === '' || (selectedHost && counts.has(selectedHost)) ? selectedHost : firstHost;
  const rows = host ? filtered.filter((row) => row.host_name === host) : filtered;
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const current = Math.min(page, pages - 1);
  const start = current * PAGE_SIZE;

  /** Number of containers bound to a given host account, or null when unknown. */
  function containerCount(hostName: string, username: string): number | null {
    const index = containerIndex[hostName];
    if (!index) return null;
    const link = index.accounts.find(account => account.account === username);
    if (!link) return 0;
    return index.containers.filter(item => item.binding?.link_id === link.link_id).length;
  }

  function changeHost(name: string): void {
    setSelectedHost(name);
    setPage(0);
  }

  const summary = data?.summary ?? {};
  const progress = scan.data ?? data?.usage_scan;
  const running = progress?.running === true;
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !running) {
      setNotice(null);
      reload();
    }
    wasRunning.current = running;
  }, [running, reload]);

  async function refresh(forceUsage: boolean): Promise<void> {
    setBusy(true);
    setNotice(null);
    try {
      const result = await postJson<{started?: boolean}>('/api/users/refresh', forceUsage ? { usage: true } : {});
      setNotice(result.started === false ? '已有扫描在运行，已同步进度。' : '已提交扫描请求。');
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

      <div className="filter-bar">
        <div className="tabs access-tabs">
          {([
            ['accounts', '账号'],
            ...(props.canWrite ? [['containers', '容器'] as [UsersTab, string], ['claims', '待审核'] as [UsersTab, string]] : []),
          ] as Array<[UsersTab, string]>).map(([id, label]) => (
            <button key={id} type="button" className={`tab ${tab === id ? 'is-active' : ''}`}
              onClick={() => setTab(id)}>{label}</button>
          ))}
        </div>
      </div>

      {tab === 'containers' && props.canWrite ? (
        <ContainerBindings
          hosts={data?.hosts ?? []}
          canWrite={props.canWrite === true}
          focus={props.containerFocus ?? null}
          onConsumedFocus={() => props.onConsumedContainerFocus?.()}
          onNotice={(message) => setNotice(message)}
          onChanged={() => setCountsVersion(value => value + 1)}
        />
      ) : null}

      {tab === 'claims' && props.canWrite ? <ContainerClaimsReview onNotice={setNotice} /> : null}

      {tab !== 'accounts' ? null : <>
      {notice ? <p className="home-sub">{notice}</p> : null}
      {scan.error && <ErrorBanner message={`扫描进度更新失败 · ${scan.error}`} onRetry={scan.reload} />}
      {progress && <ScanProgress status={progress} />}
      {data?.usage_hint ? <p className="home-sub">{data.usage_hint}</p> : null}

      <div className="stat-grid">
        <StatCard label="账号总数" value={formatNumber(summary.total)} foot={`${formatNumber(summary.present)} 在册 · ${formatNumber(summary.missing)} 已消失`} tone={(summary.missing ?? 0) > 0 ? 'warn' : 'default'} />
        <StatCard label="目录异常" value={formatNumber(summary.directory_issues)} foot="家目录、数据目录或属主异常" tone={(summary.directory_issues ?? 0) > 0 ? 'warn' : 'default'} />
        <StatCard label="docker 组缺失" value={formatNumber(summary.docker_issues)} foot="无法使用容器" tone={(summary.docker_issues ?? 0) > 0 ? 'warn' : 'default'} />
        <StatCard label="家目录占用" value={sizeLabel(summary.home_bytes)} foot={`/data ${sizeLabel(summary.data_bytes)}`} />
      </div>

      <Card
        title="账号清单"
        hint={`${host || '全部主机'} · ${rows.length} 条`}
        action={
          <div className="filter-fields">
            <select value={state} onChange={(event) => {
              setState(event.target.value);
              changeHost('');
            }} aria-label="按状态筛选">
              <option value="directory">目录异常</option>
              <option value="docker">缺少 docker 组</option>
              <option value="all">全部状态</option>
              <option value="present">正常</option>
              <option value="missing">已消失</option>
            </select>
            <input
              type="search"
              value={query}
              placeholder="全局搜索账号或 UID" title="支持主机、账号、UID、姓名、目录和主组"
              aria-label="搜索账号"
              onChange={(event) => {
                setQuery(event.target.value);
                changeHost('');
              }}
            />
          </div>
        }
      >
        <div className="account-navigation">
          <div className="tabs" role="group" aria-label="按主机筛选">
            {hostChoices.map(([name, count]) => (
              <button type="button" key={name} aria-pressed={host === name}
                className={host === name ? 'tab is-active' : 'tab'} onClick={() => changeHost(name)}>
                {name || '全部'} <span className="tab-count">{count}</span>
              </button>
            ))}
          </div>
          {pages > 1 && <div className="pager">
            <button className="btn-secondary" disabled={current === 0} onClick={() => setPage(current - 1)}>上一页</button>
            <span className="pager-note">{current + 1} / {pages}</span>
            <button className="btn-secondary" disabled={current + 1 === pages} onClick={() => setPage(current + 1)}>下一页</button>
          </div>}
        </div>
        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                {host === '' && <th>主机</th>}
                <th>账号</th>
                <th>权限</th>
                <th>容器</th>
                <th>存储</th>
                <th>状态</th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? <EmptyRow colSpan={host === '' ? 6 : 5} text="没有符合条件的账号" /> : null}
              {rows.slice(start, start + PAGE_SIZE).map((row) => {
                const tone = accountStateLabel(row.state);
                const issues = row.issues ?? [];
                const directory = hasDirectoryIssue(row);
                return (
                  <tr
                    key={`${row.host_name}:${row.username}`}
                    className="row-clickable"
                    onClick={() => setSelected(row)}
                  >
                    {host === '' && <td>{row.host_name}</td>}
                    <td>
                      <span className="cell-strong">{row.username}</span>
                      {row.gecos ? <span className="cell-note">{row.gecos}</span> : null}
                      {row.uid != null ? <span className="cell-note">UID {row.uid}</span> : null}
                    </td>
                    <td>
                      {row.in_sudo ? <Pill text="sudo" tone="warn" /> : null}
                      {row.in_docker ? <Pill text="docker" tone="muted" /> : null}
                      {!row.in_sudo && !row.in_docker ? <span className="cell-muted">—</span> : null}
                    </td>
                    <td className="cell-muted">{containerCount(row.host_name, row.username) ?? '—'}</td>
                    <td className="cell-muted">
                      {row.home_exists ? storageLabel(row) : <Pill text="家目录缺失" tone="danger" />}
                      {row.usage_stale ? <span className="cell-note">统计已过期</span> : null}
                    </td>
                    <td>
                      {row.state === 'present' && (directory || issues.includes('docker')) ? (
                        <>
                          {directory && <Pill text="目录异常" tone="warn" />}
                          {issues.includes('docker') && <Pill text="缺 docker" tone="warn" />}
                        </>
                      ) : <Pill text={tone.text} tone={tone.tone} />}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>
      </>}

      {selected ? (
        <AccountDialog
          row={selected}
          canWrite={props.canWrite === true}
          containerData={containerIndex[selected.host_name]}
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
  containerData?: ContainersResponse;
  onClose(): void;
  onOperate(operation: UserOperation): void;
}): React.JSX.Element {
  const row = props.row;
  const issues = row.issues ?? [];
  const link = props.containerData?.accounts.find(account => account.account === row.username);
  const bound = props.containerData && link
    ? props.containerData.containers.filter(item => item.binding?.link_id === link.link_id)
    : null;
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
        {props.canWrite ? <>
          <div className="dialog-subtitle">容器绑定</div>
          {bound == null ? (
            <p className="settings-note">容器归属未读取。</p>
          ) : bound.length === 0 ? (
            <p className="settings-note">该账号暂无绑定的容器。</p>
          ) : (
            <ul className="issue-list">
              {bound.map(item => (
                <li key={item.container_ref}>
                  {item.name} · {item.container_ref} · {item.binding?.kind === 'shared' ? '共享' : '独占'}
                  {item.running ? '' : '（离线）'}
                </li>
              ))}
            </ul>
          )}
        </> : null}
        {props.canWrite ? (
          <div className="modal-actions">
            <button type="button" className="btn-secondary" onClick={() => props.onOperate('reset')}>
              重置密码
            </button>
            {row.state === 'present' ? (
              <>
                <button type="button" className="btn-secondary" onClick={() => props.onOperate('disable')}>
                  停用账号
                </button>
                <button type="button" className="btn-secondary" onClick={() => props.onOperate('enable')}>
                  恢复账号
                </button>
              </>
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
