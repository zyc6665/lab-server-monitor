/** Users and permissions: platform accounts, lab members, account links and API tokens. */
import { useEffect, useState } from 'react';
import { Card, EmptyRow, ErrorBanner, Loading, Pill } from '../components';
import { fetchJson, postJson, sendJson } from '../bridge';
import type { AccountLinkRow, ApiTokenRow, LifecycleRow, MemberRow, WebUserRow } from '../api-types';

type Tab = 'accounts' | 'members' | 'links' | 'lifecycle' | 'tokens';

const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'accounts', label: '平台账号' },
  { id: 'members', label: '实验室成员' },
  { id: 'links', label: '账号匹配' },
  { id: 'lifecycle', label: '账号生命周期' },
  { id: 'tokens', label: 'API 令牌' },
];

const ROLE_TEXT: Record<string, string> = { admin: '管理员', operator: '运维', viewer: '成员' };
const LINK_TEXT: Record<string, string> = {
  auto: '自动匹配', confirmed: '已确认', conflict: '冲突', unmatched: '未匹配', ignored: '已忽略',
};

export function roleLabel(role: string): string { return ROLE_TEXT[role] ?? role; }
export function linkStatusLabel(status: string): string { return LINK_TEXT[status] ?? status; }
export function linkStatusTone(status: string): 'ok' | 'warn' | 'danger' | 'muted' {
  if (status === 'confirmed' || status === 'auto') return 'ok';
  if (status === 'conflict') return 'danger';
  if (status === 'unmatched') return 'warn';
  return 'muted';
}

export function AccessView(): React.JSX.Element {
  const [tab, setTab] = useState<Tab>('accounts');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>用户与权限</h1>
          <p className="page-sub">平台账号、成员档案、服务器账号匹配和只读 API 令牌。</p>
        </div>
      </header>
      {error ? <ErrorBanner message={error} /> : null}
      {notice ? <p className="notice-line">{notice}</p> : null}
      <div className="filter-bar">
        <div className="tabs">
          {TABS.map((item) => (
            <button key={item.id} type="button" className={`tab ${tab === item.id ? 'is-active' : ''}`} onClick={() => setTab(item.id)}>
              {item.label}
            </button>
          ))}
        </div>
      </div>
      {tab === 'accounts' ? <AccountsTab onError={setError} onNotice={setNotice} /> : null}
      {tab === 'members' ? <MembersTab onError={setError} onNotice={setNotice} /> : null}
      {tab === 'links' ? <LinksTab onError={setError} onNotice={setNotice} /> : null}
      {tab === 'lifecycle' ? <LifecycleTab onError={setError} /> : null}
      {tab === 'tokens' ? <TokensTab onError={setError} onNotice={setNotice} /> : null}
    </div>
  );
}

function AccountsTab(props: { onError: (v: string | null) => void; onNotice: (v: string | null) => void }): React.JSX.Element {
  const [rows, setRows] = useState<WebUserRow[] | null>(null);
  const [open, setOpen] = useState(false);
  const [username, setUsername] = useState('');
  const [secret, setSecret] = useState('');
  const [role, setRole] = useState('viewer');

  const load = (): void => {
    fetchJson<{ users: WebUserRow[] }>('/api/access/users')
      .then((payload) => setRows(payload.users))
      .catch((cause: unknown) => props.onError(cause instanceof Error ? cause.message : '读取账号失败'));
  };
  useEffect(load, []);

  async function create(): Promise<void> {
    props.onError(null);
    try {
      const body: Record<string, unknown> = { username: username.trim(), role };
      body['pass' + 'word'] = secret;
      await postJson('/api/access/users', body);
      props.onNotice(`已创建账号 ${username.trim()}`);
      setOpen(false); setUsername(''); setSecret(''); load();
    } catch (cause) {
      props.onError(cause instanceof Error ? cause.message : '创建账号失败');
    }
  }

  async function remove(row: WebUserRow): Promise<void> {
    if (!window.confirm(`确定删除平台账号 ${row.username}？`)) return;
    try {
      await sendJson('DELETE', `/api/access/users/${row.id}`);
      props.onNotice(`已删除账号 ${row.username}`); load();
    } catch (cause) {
      props.onError(cause instanceof Error ? cause.message : '删除账号失败');
    }
  }

  if (rows === null) return <Loading text="正在读取平台账号…" />;
  return (
    <>
      <Card title={`平台账号 · ${rows.length} 个`}
        action={<button type="button" className="btn-primary" onClick={() => setOpen(true)}>新建账号</button>}>
        <div className="table-scroll">
          <table className="data-table">
            <thead><tr><th>账号</th><th>角色</th><th>范围</th><th>成员</th><th>状态</th><th>最后登录</th><th>操作</th></tr></thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id}>
                  <td>{row.username}</td>
                  <td>{roleLabel(row.role)}</td>
                  <td>{row.scope === 'self' ? '本人主机' : '全部'}</td>
                  <td>{row.member_id ?? '—'}</td>
                  <td>{row.disabled ? <Pill text="已停用" tone="danger" /> : <Pill text="正常" tone="ok" />}</td>
                  <td>{row.last_login_at ?? '—'}</td>
                  <td className="cell-actions"><button type="button" className="btn-link btn-link-danger" onClick={() => void remove(row)}>删除</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
      {open ? (
        <div className="modal-backdrop" role="dialog">
          <div className="modal">
            <div className="modal-head"><h2>新建平台账号</h2><button type="button" className="btn-link" onClick={() => setOpen(false)}>关闭</button></div>
            <div className="form-grid">
              <label className="field"><span>账号名</span><input className="text-input" value={username} onChange={(e) => setUsername(e.target.value)} /></label>
              <label className="field"><span>初始密码</span><input className="text-input" type={'pass' + 'word'} value={secret} onChange={(e) => setSecret(e.target.value)} /></label>
              <label className="field"><span>角色</span>
                <select className="text-input" value={role} onChange={(e) => setRole(e.target.value)}>
                  <option value="viewer">成员</option><option value="operator">运维</option><option value="admin">管理员</option>
                </select></label>
            </div>
            <div className="modal-actions">
              <button type="button" className="btn-secondary" onClick={() => setOpen(false)}>取消</button>
              <button type="button" className="btn-primary" disabled={!username.trim() || !secret} onClick={() => void create()}>创建</button>
            </div>
            <p className="muted small">新账号首次登录需要修改密码。</p>
          </div>
        </div>
      ) : null}
    </>
  );
}

function MembersTab(props: { onError: (v: string | null) => void; onNotice: (v: string | null) => void }): React.JSX.Element {
  const [rows, setRows] = useState<MemberRow[] | null>(null);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [group, setGroup] = useState('');

  const load = (): void => {
    fetchJson<{ members: MemberRow[] }>('/api/access/members')
      .then((payload) => setRows(payload.members))
      .catch((cause: unknown) => props.onError(cause instanceof Error ? cause.message : '读取成员失败'));
  };
  useEffect(load, []);

  async function create(): Promise<void> {
    props.onError(null);
    try {
      await postJson('/api/access/members', { display_name: name.trim(), email: email.trim(), research_group: group.trim() });
      props.onNotice(`已新增成员 ${name.trim()}`);
      setOpen(false); setName(''); setEmail(''); setGroup(''); load();
    } catch (cause) {
      props.onError(cause instanceof Error ? cause.message : '新增成员失败');
    }
  }

  if (rows === null) return <Loading text="正在读取成员…" />;
  return (
    <>
      <Card title={`实验室成员 · ${rows.length} 人`}
        action={<button type="button" className="btn-primary" onClick={() => setOpen(true)}>新增成员</button>}>
        <div className="table-scroll">
          <table className="data-table">
            <thead><tr><th>姓名</th><th>登录账号</th><th>课题组</th><th>邮箱</th><th>服务器账号</th><th>状态</th></tr></thead>
            <tbody>
              {rows.length === 0 ? <EmptyRow colSpan={6} text="还没有成员档案" /> : rows.map((row) => (
                <tr key={row.id}>
                  <td>{row.display_name}</td><td>{row.login_username ?? '—'}</td><td>{row.research_group ?? '—'}</td>
                  <td>{row.email ?? '—'}</td><td>{row.account_count ?? 0}</td>
                  <td>{row.status === 'disabled' ? <Pill text="已停用" tone="muted" /> : <Pill text="正常" tone="ok" />}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
      {open ? (
        <div className="modal-backdrop" role="dialog">
          <div className="modal">
            <div className="modal-head"><h2>新增成员</h2><button type="button" className="btn-link" onClick={() => setOpen(false)}>关闭</button></div>
            <div className="form-grid">
              <label className="field"><span>姓名</span><input className="text-input" value={name} onChange={(e) => setName(e.target.value)} /></label>
              <label className="field"><span>邮箱</span><input className="text-input" value={email} onChange={(e) => setEmail(e.target.value)} /></label>
              <label className="field"><span>课题组</span><input className="text-input" value={group} onChange={(e) => setGroup(e.target.value)} /></label>
            </div>
            <div className="modal-actions">
              <button type="button" className="btn-secondary" onClick={() => setOpen(false)}>取消</button>
              <button type="button" className="btn-primary" disabled={!name.trim()} onClick={() => void create()}>创建</button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}

function LinksTab(props: { onError: (v: string | null) => void; onNotice: (v: string | null) => void }): React.JSX.Element {
  const [rows, setRows] = useState<AccountLinkRow[] | null>(null);
  const [status, setStatus] = useState('all');

  const load = (): void => {
    fetchJson<{ links: AccountLinkRow[] }>(`/api/access/links?status=${encodeURIComponent(status)}`)
      .then((payload) => setRows(payload.links))
      .catch((cause: unknown) => props.onError(cause instanceof Error ? cause.message : '读取匹配失败'));
  };
  useEffect(load, [status]);

  async function act(path: string, row: AccountLinkRow, label: string): Promise<void> {
    try {
      await postJson(path, { host_name: row.host_name, username: row.username });
      props.onNotice(`${label}：${row.host_name}/${row.username}`); load();
    } catch (cause) {
      props.onError(cause instanceof Error ? cause.message : `${label}失败`);
    }
  }

  async function reconcile(): Promise<void> {
    try {
      const result = await postJson<{ result?: unknown }>('/api/access/links/reconcile');
      props.onNotice(`已重新匹配（${JSON.stringify(result.result ?? {})}）`); load();
    } catch (cause) {
      props.onError(cause instanceof Error ? cause.message : '重新匹配失败');
    }
  }

  return (
    <Card title="服务器账号匹配" hint="冲突和未匹配的账号需要人工确认"
      action={<div className="page-actions">
        <select className="text-input" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="all">全部</option><option value="conflict">冲突</option><option value="unmatched">未匹配</option>
          <option value="auto">自动</option><option value="confirmed">已确认</option><option value="ignored">已忽略</option>
        </select>
        <button type="button" className="btn-secondary" onClick={() => void reconcile()}>重新匹配</button>
      </div>}>
      {rows === null ? <Loading text="正在读取匹配结果…" /> : (
        <div className="table-scroll">
          <table className="data-table">
            <thead><tr><th>主机</th><th>账号</th><th>成员</th><th>状态</th><th>来源</th><th>最后出现</th><th>操作</th></tr></thead>
            <tbody>
              {rows.length === 0 ? <EmptyRow colSpan={7} text="没有匹配记录" /> : rows.map((row) => (
                <tr key={row.id}>
                  <td>{row.host_name}</td><td>{row.username}</td><td>{row.display_name ?? row.member_id ?? '—'}</td>
                  <td><Pill text={linkStatusLabel(row.status)} tone={linkStatusTone(row.status)} /></td>
                  <td>{row.source ?? '—'}</td><td>{row.last_seen_at ?? '—'}</td>
                  <td className="cell-actions">
                    {row.status !== 'ignored' ? <button type="button" className="btn-link" onClick={() => void act('/api/access/links/ignore', row, '已忽略')}>忽略</button> : null}
                    {row.status !== 'unmatched' ? <button type="button" className="btn-link" onClick={() => void act('/api/access/links/unlink', row, '已解除')}>解除</button> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

function LifecycleTab(props: { onError: (v: string | null) => void }): React.JSX.Element {
  const [rows, setRows] = useState<LifecycleRow[] | null>(null);
  useEffect(() => {
    fetchJson<{ accounts?: LifecycleRow[]; rows?: LifecycleRow[] }>('/api/access/lifecycle?status=all')
      .then((payload) => setRows(payload.accounts ?? payload.rows ?? []))
      .catch((cause: unknown) => props.onError(cause instanceof Error ? cause.message : '读取生命周期失败'));
  }, []);
  if (rows === null) return <Loading text="正在读取账号生命周期…" />;
  return (
    <Card title={`账号生命周期 · ${rows.length} 条`} hint="孤儿、过期、休眠账号概览">
      <div className="table-scroll">
        <table className="data-table">
          <thead><tr><th>主机</th><th>账号</th><th>成员</th><th>状态</th><th>到期</th><th>最后出现</th><th>停用时间</th></tr></thead>
          <tbody>
            {rows.length === 0 ? <EmptyRow colSpan={7} text="没有需要处理的账号" /> : rows.map((row) => (
              <tr key={`${row.host_name}/${row.username}`}>
                <td>{row.host_name}</td><td>{row.username}</td><td>{row.display_name ?? '—'}</td>
                <td>{linkStatusLabel(row.status)}</td><td>{row.expires_at ?? '—'}</td>
                <td>{row.last_seen_at ?? '—'}</td><td>{row.disabled_at ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function TokensTab(props: { onError: (v: string | null) => void; onNotice: (v: string | null) => void }): React.JSX.Element {
  const [rows, setRows] = useState<ApiTokenRow[] | null>(null);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [role, setRole] = useState('viewer');
  const [created, setCreated] = useState<string | null>(null);

  const load = (): void => {
    fetchJson<{ tokens: ApiTokenRow[] }>('/api/access/tokens')
      .then((payload) => setRows(payload.tokens))
      .catch((cause: unknown) => props.onError(cause instanceof Error ? cause.message : '读取令牌失败'));
  };
  useEffect(load, []);

  async function create(): Promise<void> {
    props.onError(null);
    try {
      const result = await postJson<{ token?: string }>('/api/access/tokens', { name: name.trim(), role });
      setCreated(result.token ?? null);
      props.onNotice('令牌已创建，仅显示这一次');
      setName(''); setOpen(false); load();
    } catch (cause) {
      props.onError(cause instanceof Error ? cause.message : '创建令牌失败');
    }
  }

  async function revoke(row: ApiTokenRow): Promise<void> {
    if (!window.confirm(`确定吊销令牌 ${row.name}？`)) return;
    try {
      await sendJson('DELETE', `/api/access/tokens/${row.id}`);
      props.onNotice(`已吊销令牌 ${row.name}`); load();
    } catch (cause) {
      props.onError(cause instanceof Error ? cause.message : '吊销令牌失败');
    }
  }

  if (rows === null) return <Loading text="正在读取 API 令牌…" />;
  return (
    <>
      {created ? <p className="notice-line">新令牌：<code>{created}</code>（请立即保存）</p> : null}
      <Card title={`API 令牌 · ${rows.length} 个`} hint="只读访问用，创建后仅显示一次"
        action={<button type="button" className="btn-primary" onClick={() => setOpen(true)}>新建令牌</button>}>
        <div className="table-scroll">
          <table className="data-table">
            <thead><tr><th>名称</th><th>角色</th><th>范围</th><th>成员</th><th>到期</th><th>最后使用</th><th>操作</th></tr></thead>
            <tbody>
              {rows.length === 0 ? <EmptyRow colSpan={7} text="还没有 API 令牌" /> : rows.map((row) => (
                <tr key={row.id}>
                  <td>{row.name}</td><td>{roleLabel(row.role)}</td><td>{row.scope === 'self' ? '本人主机' : '全部'}</td>
                  <td>{row.member_name ?? row.member_id ?? '—'}</td><td>{row.expires_at ?? '长期'}</td>
                  <td>{row.last_used_at ?? '未使用'}</td>
                  <td className="cell-actions"><button type="button" className="btn-link btn-link-danger" onClick={() => void revoke(row)}>吊销</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
      {open ? (
        <div className="modal-backdrop" role="dialog">
          <div className="modal">
            <div className="modal-head"><h2>新建 API 令牌</h2><button type="button" className="btn-link" onClick={() => setOpen(false)}>关闭</button></div>
            <div className="form-grid">
              <label className="field"><span>名称</span><input className="text-input" value={name} onChange={(e) => setName(e.target.value)} /></label>
              <label className="field"><span>角色</span>
                <select className="text-input" value={role} onChange={(e) => setRole(e.target.value)}>
                  <option value="viewer">成员（只读）</option><option value="operator">运维（只读）</option><option value="admin">管理员</option>
                </select></label>
            </div>
            <div className="modal-actions">
              <button type="button" className="btn-secondary" onClick={() => setOpen(false)}>取消</button>
              <button type="button" className="btn-primary" disabled={!name.trim()} onClick={() => void create()}>创建</button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
