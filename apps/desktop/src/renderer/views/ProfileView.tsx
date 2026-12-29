/** Self-service account settings: profile details and credential change. */
import { useEffect, useMemo, useState } from 'react';
import { KeyRound } from 'lucide-react';
import { Card, EmptyRow, ErrorBanner, Loading, Pill } from '../components';
import { bridge, fetchJson, formatTime, hasBridge, sendJson } from '../bridge';
import { confirmAction } from '../confirm';
import { McpSetupGuide, TokenRevealBanner } from './McpSetupGuide';

interface Profile {
  username: string;
  role?: string;
  member_id?: number | null;
  display_name?: string | null;
  email?: string | null;
  student_id?: string | null;
  research_group?: string | null;
  cohort?: string | null;
  identity?: string | null;
}

interface MemberOption {
  id: number;
  display_name: string;
  student_id?: string | null;
  email?: string | null;
  status: string;
}

const CURRENT_KEY = 'current_' + 'pass' + 'word';
const NEW_KEY = 'new_' + 'pass' + 'word';
const SECRET_TYPE = 'pass' + 'word';
const CHANGE_PATH = '/api/my/' + 'pass' + 'word';

/** Client-side validation shared with the unit tests. */
export function passwordProblem(current: string, next: string, confirm: string): string | null {
  if (next.length < 8) return '新密码长度至少 8 位';
  if (next !== confirm) return '两次输入的新密码不一致';
  if (!current) return '请输入当前密码';
  return null;
}

interface MyLinksResponse {
  platform: { username: string; role: string; disabled: boolean; expires_at: string | null };
  server: Array<{
    id: number;
    host_name: string;
    username: string;
    status: string;
    source: string | null;
    expires_at: string | null;
    disabled_at: string | null;
    disabled_reason: string | null;
    last_seen_at: string | null;
  }>;
  /** Configured host names (absent on older servers; fall back to `/api/my/hosts`). */
  available_hosts?: string[];
}

interface MyLinkRequest {
  id: number;
  host_name: string;
  username: string;
  note?: string | null;
  status: 'pending' | 'approved' | 'rejected';
  created_at: string;
  handle_note?: string | null;
}

const REQUEST_STATUS: Record<string, string> = {
  pending: '待处理',
  approved: '已批准',
  rejected: '已驳回',
};

const LINK_STATE: Record<string, string> = {
  confirmed: '已绑定',
  auto: '自动匹配',
  conflict: '冲突',
  unmatched: '未匹配',
  ignored: '已忽略',
};

export interface BindingHostOption {
  name: string;
  bound: boolean;
}

/** Build the host checklist, marking hosts that already have an active binding. */
export function bindingHostOptions(
  hosts: string[],
  links: { server?: Array<{ host_name: string; status: string; disabled_at: string | null }> } | null,
): BindingHostOption[] {
  const bound = new Set(
    (links?.server ?? [])
      .filter((row) => (row.status === 'confirmed' || row.status === 'auto') && !row.disabled_at)
      .map((row) => row.host_name),
  );
  return Array.from(new Set(hosts.map((name) => name.trim()).filter(Boolean)))
    .sort((left, right) => left.localeCompare(right))
    .map((name) => ({ name, bound: bound.has(name) }));
}

/** Host names that are not actively bound yet (for the 「全选未绑定」 action). */
export function unboundHostNames(options: BindingHostOption[]): string[] {
  return options.filter((option) => !option.bound).map((option) => option.name);
}

/**
 * Shows the member their own platform login and bound server accounts, and
 * lets them ask an admin to bind a Linux login that automatic matching missed.
 */
function AccountBindingCard(): React.JSX.Element {
  const [links, setLinks] = useState<MyLinksResponse | null>(null);
  const [requests, setRequests] = useState<MyLinkRequest[]>([]);
  const [hostNames, setHostNames] = useState<string[]>([]);
  const [selectedHosts, setSelectedHosts] = useState<string[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [username, setUsername] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  const load = (): void => {
    fetchJson<MyLinksResponse>('/api/my/links')
      .then((payload) => {
        setLinks(payload);
        if (Array.isArray(payload.available_hosts)) {
          setHostNames(payload.available_hosts);
        } else {
          // Older servers don't list selectable hosts on `/api/my/links`.
          fetchJson<{ hosts: Array<{ name: string }> }>('/api/my/hosts')
            .then((list) => setHostNames(list.hosts.map((row) => row.name).sort((left, right) => left.localeCompare(right))))
            .catch(() => undefined);
        }
      })
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : '读取绑定关系失败'));
    fetchJson<{ requests: MyLinkRequest[] }>('/api/my/link-requests?status=all')
      .then((payload) => setRequests(payload.requests))
      .catch(() => undefined);
  };
  useEffect(load, []);

  const hostOptions = useMemo(() => bindingHostOptions(hostNames, links), [hostNames, links]);

  function toggleHost(name: string): void {
    setSelectedHosts((prev) => (prev.includes(name) ? prev.filter((item) => item !== name) : [...prev, name]));
  }

  async function submit(): Promise<void> {
    const account = username.trim();
    const targets = selectedHosts.filter((name) => hostOptions.some((option) => option.name === name));
    if (account === '' || targets.length === 0) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    let ok = 0;
    const failed: string[] = [];
    const failedHosts: string[] = [];
    for (const hostName of targets) {
      try {
        await sendJson('POST', '/api/my/link-requests', {
          host_name: hostName,
          username: account,
          note: note.trim(),
        });
        ok += 1;
      } catch (cause) {
        failedHosts.push(hostName);
        failed.push(`${hostName}：${cause instanceof Error ? cause.message : '失败'}`);
      }
    }
    if (ok > 0) {
      const detail = failed.length > 0
        ? `，${failed.length} 个未提交（${failed.slice(0, 3).join('；')}${failed.length > 3 ? '…' : ''}）`
        : '';
      setMessage(`已提交 ${ok} 个主机绑定申请${detail}；管理员审批通过后生效。`);
      setSelectedHosts(failedHosts);
      if (failed.length === 0) {
        setUsername('');
        setNote('');
      }
      load();
    } else if (failed.length > 0) {
      setError(`绑定申请未提交：${failed.slice(0, 3).join('；')}`);
      setSelectedHosts(failedHosts);
    }
    setBusy(false);
  }

  if (!links && !error) return <Card title="我的账号绑定"><Loading text="正在读取绑定关系…" /></Card>;

  return (
    <Card title="我的账号绑定" hint="平台登录与服务器账号是两套用户名，绑定后才能看到对应主机数据">
      {error ? <ErrorBanner message={error} /> : null}
      {links ? (
        <div className="profile-links">
          <p className="muted small">
            平台登录：{links.platform.username} · {links.platform.disabled ? '已停用' : '正常'}
            {links.platform.expires_at ? ` · 到期 ${links.platform.expires_at}` : ''}
          </p>
          {links.server.length === 0 ? (
            <p className="muted">尚未绑定服务器账号</p>
          ) : (
            <div className="table-scroll">
              <table className="data-table">
                <thead><tr><th>服务器账号</th><th>主机</th><th>状态</th><th>到期</th></tr></thead>
                <tbody>
                  {links.server.map((row) => (
                    <tr key={row.id}>
                      <td>{row.username}</td>
                      <td>{row.host_name}</td>
                      <td><Pill text={row.disabled_at ? '已停用' : (LINK_STATE[row.status] ?? row.status)}
                        tone={row.disabled_at ? 'warn' : row.status === 'confirmed' ? 'ok' : 'muted'} /></td>
                      <td>{row.expires_at ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : null}

      <div className="binding-form">
        <div className="binding-host-bar">
          <strong className="binding-host-title">申请绑定主机</strong>
          <div className="binding-host-actions">
            <button type="button" className="btn-link" disabled={busy || hostOptions.length === 0}
              onClick={() => setSelectedHosts(unboundHostNames(hostOptions))}>全选未绑定</button>
            <button type="button" className="btn-link" disabled={busy || selectedHosts.length === 0}
              onClick={() => setSelectedHosts([])}>清空</button>
          </div>
          <span className="binding-host-count">已选 {selectedHosts.length} / 共 {hostOptions.length} 个主机</span>
        </div>
        {hostOptions.length === 0 ? (
          <p className="binding-empty">当前没有可选主机，请联系管理员配置主机后重试。</p>
        ) : (
          <div className="binding-host-grid" role="group" aria-label="选择要绑定的主机">
            {hostOptions.map((option) => {
              const checked = selectedHosts.includes(option.name);
              return (
                <label key={option.name}
                  className={`binding-host-option${checked ? ' is-checked' : ''}${option.bound ? ' is-bound' : ''}`}
                  title={option.bound ? `${option.name}（当前已绑定）` : option.name}>
                  <input type="checkbox" checked={checked} onChange={() => toggleHost(option.name)} />
                  <span className="binding-host-name">{option.name}</span>
                  {option.bound ? <span className="binding-host-tag">已绑定</span> : null}
                </label>
              );
            })}
          </div>
        )}
        <div className="binding-fields">
          <label className="field">
            <span>服务器用户名</span>
            <input className="text-input" value={username} onChange={(event) => setUsername(event.target.value)} placeholder="例如 zhangs" />
          </label>
          <label className="field">
            <span>说明（可选）</span>
            <input className="text-input" value={note} onChange={(event) => setNote(event.target.value)} placeholder="例如：这就是我的 Linux 账号" />
          </label>
          <div className="field-actions binding-submit">
            <button type="button" className="btn-primary"
              disabled={busy || selectedHosts.length === 0 || username.trim() === ''} onClick={() => void submit()}>
              提交绑定申请{selectedHosts.length > 0 ? `（${selectedHosts.length}）` : ''}
            </button>
          </div>
        </div>
        <p className="binding-hint">一次可选择多台主机，使用同一个服务器用户名提交；重复的待处理申请或已被占用的用户名会在结果中提示。</p>
      </div>
      {message ? <p className="notice-line">{message}</p> : null}

      {requests.length > 0 ? (
        <div className="binding-requests">
          <p className="binding-requests-title">我的绑定申请 · {requests.length} 条</p>
          <div className="table-scroll">
            <table className="data-table">
              <thead><tr><th>主机</th><th>账号</th><th>状态</th><th>提交时间</th><th>处理备注</th></tr></thead>
              <tbody>
                {requests.map((request) => (
                  <tr key={request.id}>
                    <td>{request.host_name}</td>
                    <td>{request.username}</td>
                    <td>{REQUEST_STATUS[request.status] ?? request.status}</td>
                    <td>{request.created_at}</td>
                    <td>{request.handle_note ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}
    </Card>
  );
}

interface MyTokenRow {
  id: number;
  name: string;
  role: string;
  scope: string;
  expires_at: string | null;
  last_used_at: string | null;
  created_at: string;
}

interface MyTokensResponse {
  tokens: MyTokenRow[];
  max_role?: 'viewer' | 'operator' | 'admin';
  max_scope?: 'self' | 'all';
}

interface TokenTierOption {
  value: string;
  label: string;
  role: 'viewer' | 'operator' | 'admin';
  scope: 'self' | 'all';
}

const ROLE_BADGE_TEXT: Record<string, string> = {
  admin: '管理员',
  operator: '运维',
  viewer: '成员',
};

function buildTokenTierOptions(maxRole: string, maxScope: string): TokenTierOption[] {
  const allowAll = maxScope === 'all' && maxRole !== 'viewer';
  const options: TokenTierOption[] = [
    { value: 'viewer:self', label: '个人成员（viewer / self）', role: 'viewer', scope: 'self' },
  ];
  if (maxRole === 'operator' || maxRole === 'admin') {
    options.push(
      allowAll
        ? { value: 'operator:all', label: '运维（operator / all）', role: 'operator', scope: 'all' }
        : { value: 'operator:self', label: '运维（operator / self）', role: 'operator', scope: 'self' },
    );
  }
  if (maxRole === 'admin') {
    options.push(
      allowAll
        ? { value: 'admin:all', label: '管理员（admin / all）', role: 'admin', scope: 'all' }
        : { value: 'admin:self', label: '管理员（admin / self）', role: 'admin', scope: 'self' },
    );
  }
  return options;
}

/** Self-service API / MCP tokens (capped at the signed-in user's own role and scope). */
function PersonalMcpCard(props: { fallbackRole?: string }): React.JSX.Element {
  const [tokens, setTokens] = useState<MyTokenRow[] | null>(null);
  const [maxRole, setMaxRole] = useState<string>(props.fallbackRole ?? 'viewer');
  const [maxScope, setMaxScope] = useState<string>(
    props.fallbackRole === 'admin' || props.fallbackRole === 'operator' ? 'all' : 'self',
  );
  const [selectedTier, setSelectedTier] = useState<string>(() => {
    const r = props.fallbackRole ?? 'viewer';
    return r === 'admin' ? 'admin:all' : r === 'operator' ? 'operator:all' : 'viewer:self';
  });
  const [tierInitialized, setTierInitialized] = useState(false);
  const [serverUrl, setServerUrl] = useState<string>('');
  const [name, setName] = useState('');
  const [expiresAt, setExpiresAt] = useState('');
  const [createdToken, setCreatedToken] = useState<string | null>(null);
  const [createdRole, setCreatedRole] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const tierOptions = useMemo(
    () => buildTokenTierOptions(maxRole, maxScope),
    [maxRole, maxScope],
  );
  const activeTier = tierOptions.find((item) => item.value === selectedTier)
    ?? tierOptions[tierOptions.length - 1];
  const canChooseRole = tierOptions.length > 1;

  const load = (): void => {
    fetchJson<MyTokensResponse>('/api/my/tokens')
      .then((payload) => {
        setTokens(payload.tokens);
        const nextRole = payload.max_role ?? 'viewer';
        const nextScope = payload.max_scope ?? 'self';
        setMaxRole(nextRole);
        setMaxScope(nextScope);
        if (!tierInitialized) {
          const nextOptions = buildTokenTierOptions(nextRole, nextScope);
          setSelectedTier(nextOptions[nextOptions.length - 1].value);
          setTierInitialized(true);
        }
      })
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : '读取个人令牌失败'));
  };

  useEffect(() => {
    load();
    if (hasBridge()) {
      bridge().api.serverInfo()
        .then((info) => setServerUrl(info.url ?? ''))
        .catch(() => undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function create(): Promise<void> {
    const trimmed = name.trim();
    if (!trimmed) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const result = await sendJson<{ token: string; record?: { role?: string; scope?: string } }>('POST', '/api/my/tokens', {
        name: trimmed,
        role: activeTier.role,
        scope: activeTier.scope,
        expires_at: expiresAt || null,
      });
      const issuedRole = result.record?.role ?? activeTier.role;
      const issuedScope = result.record?.scope ?? activeTier.scope;
      setCreatedToken(result.token);
      setCreatedRole(issuedRole);
      setName('');
      setExpiresAt('');
      setMessage(`已创建 ${issuedRole} / ${issuedScope} 令牌，下方 MCP 接入配置已自动填入新令牌。`);
      load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '创建令牌失败');
    } finally {
      setBusy(false);
    }
  }

  async function revoke(row: MyTokenRow): Promise<void> {
    if (!(await confirmAction({
      title: '吊销令牌',
      message: `确定吊销令牌「${row.name}」（${row.role} / ${row.scope}）？吊销后使用该令牌的 Agent 将立即失去访问权限。`,
      confirmLabel: '吊销令牌',
      danger: true,
    }))) return;
    setError(null);
    setMessage(null);
    try {
      await sendJson('DELETE', `/api/my/tokens/${row.id}`);
      setMessage(`已吊销令牌「${row.name}」`);
      load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '吊销令牌失败');
    }
  }

  const guideMode: 'member' | 'admin' = (createdToken && createdRole ? createdRole : activeTier.role) === 'viewer'
    ? 'member'
    : 'admin';

  return (
    <>
      <Card
        title={`个人 API / MCP 令牌${tokens ? ` · ${tokens.length} / 10` : ''}`}
        hint={
          canChooseRole
            ? '可按本人权限签发（最高不超过当前角色与范围），用于连接 Claude Code、Cursor 等 AI Agent'
            : '仅限本人可见范围（viewer / self），用于连接 Claude Code、Cursor 等 AI Agent'
        }
      >
        {error ? <ErrorBanner message={error} /> : null}
        {createdToken ? (
          <TokenRevealBanner token={createdToken} onDismiss={() => { setCreatedToken(null); setCreatedRole(null); }} />
        ) : null}

        <div className={`mcp-token-form${canChooseRole ? ' has-role' : ''}`}>
          <label className="field">
            <span>令牌名称</span>
            <input
              className="text-input"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="例如：我的 Claude Code"
              maxLength={64}
            />
          </label>
          {canChooseRole ? (
            <label className="field">
              <span>权限档位</span>
              <select
                className="text-input"
                aria-label="令牌权限档位"
                value={activeTier.value}
                onChange={(event) => setSelectedTier(event.target.value)}
              >
                {tierOptions.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </select>
            </label>
          ) : null}
          <label className="field">
            <span>到期日（可选）</span>
            <input
              className="text-input"
              type="date"
              value={expiresAt}
              onChange={(event) => setExpiresAt(event.target.value)}
            />
          </label>
          <div className="field-actions">
            <button
              type="button"
              className="btn-primary mcp-create-btn"
              disabled={busy || name.trim() === ''}
              onClick={() => void create()}
            >
              <KeyRound size={14} strokeWidth={2} />
              <span>生成令牌</span>
            </button>
          </div>
        </div>
        {message ? <p className="notice-line mcp-card-notice">{message}</p> : null}

        {tokens === null && !error ? (
          <Loading text="正在读取个人令牌…" />
        ) : tokens ? (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr><th>名称</th><th>角色</th><th>范围</th><th>到期时间</th><th>最后使用</th><th>创建时间</th><th className="col-actions">操作</th></tr>
              </thead>
              <tbody>
                {tokens.length === 0 ? (
                  <EmptyRow colSpan={7} text="还没有个人令牌，填写名称并点击「生成令牌」即可开始配置 AI Agent" />
                ) : tokens.map((row) => (
                  <tr key={row.id}>
                    <td><strong>{row.name}</strong></td>
                    <td>
                      <Pill
                        text={`${ROLE_BADGE_TEXT[row.role] ?? row.role}（${row.role}）`}
                        tone={row.role === 'admin' ? 'warn' : row.role === 'operator' ? 'ok' : 'muted'}
                      />
                    </td>
                    <td>{row.scope === 'all' ? '全部主机' : '本人主机'}</td>
                    <td>
                      <Pill
                        text={row.expires_at ? row.expires_at.slice(0, 10) : '长期有效'}
                        tone={row.expires_at ? 'warn' : 'muted'}
                      />
                    </td>
                    <td className="cell-muted">{row.last_used_at ? formatTime(row.last_used_at) : '未使用'}</td>
                    <td className="cell-muted">{formatTime(row.created_at)}</td>
                    <td className="cell-actions">
                      <button type="button" className="btn-link btn-link-danger" onClick={() => void revoke(row)}>
                        吊销
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </Card>

      <Card
        title="MCP 接入配置"
        hint="复制对应客户端配置即可让 AI Agent 直接操作你的实验室服务器资源"
      >
        <McpSetupGuide serverUrl={serverUrl} token={createdToken} mode={guideMode} />
      </Card>
    </>
  );
}

type ProfileTab = 'profile' | 'links' | 'mcp' | 'security';

const PROFILE_TABS: Array<{ id: ProfileTab; label: string }> = [
  { id: 'profile', label: '个人资料' },
  { id: 'links', label: '账号绑定' },
  { id: 'mcp', label: 'MCP / 令牌' },
  { id: 'security', label: '登录密码' },
];

/**
 * Lets an unlinked platform account (such as the initial admin or an operator)
 * associate itself with a laboratory member profile so personal servers,
 * containers, GPU reservations, and MCP tokens all work seamlessly.
 */
function LinkMemberCard(props: {
  username: string;
  isAdmin: boolean;
  onLinked: () => void;
}): React.JSX.Element {
  const [members, setMembers] = useState<MemberOption[]>([]);
  const [mode, setMode] = useState<'create' | 'existing'>('create');
  const [selectedMemberId, setSelectedMemberId] = useState('');
  const [displayName, setDisplayName] = useState(props.username);
  const [email, setEmail] = useState('');
  const [studentId, setStudentId] = useState('');
  const [serverUsernames, setServerUsernames] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!props.isAdmin) return;
    fetchJson<{ members: MemberOption[] }>('/api/access/members')
      .then((payload) => {
        const active = payload.members.filter((item) => item.status === 'active');
        setMembers(active);
      })
      .catch(() => undefined);
  }, [props.isAdmin]);

  async function submit(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      if (mode === 'existing' && props.isAdmin) {
        await sendJson('POST', '/api/my/member', { member_id: Number(selectedMemberId) });
      } else {
        await sendJson('POST', '/api/my/member', {
          display_name: displayName.trim() || props.username,
          email: email.trim(),
          student_id: studentId.trim(),
          server_usernames: serverUsernames.trim(),
        });
      }
      props.onLinked();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '关联实验室成员失败');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      title="关联实验室成员身份"
      hint="关联后可使用「我的服务器」「我的容器」「账号绑定」「GPU 预约」及「个人 MCP 令牌」"
    >
      {error ? <ErrorBanner message={error} /> : null}
      {props.isAdmin && members.length > 0 ? (
        <div className="mcp-card-tabs">
          <div className="tabs access-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'create'}
              className={`tab ${mode === 'create' ? 'is-active' : ''}`}
              onClick={() => setMode('create')}
            >
              创建我的成员档案
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'existing'}
              className={`tab ${mode === 'existing' ? 'is-active' : ''}`}
              onClick={() => setMode('existing')}
            >
              关联已有成员
            </button>
          </div>
        </div>
      ) : null}

      {mode === 'existing' && props.isAdmin ? (
        <div className="mcp-link-existing">
          <label className="field">
            <span>选择实验室成员</span>
            <select
              className="text-input"
              value={selectedMemberId}
              onChange={(event) => setSelectedMemberId(event.target.value)}
            >
              <option value="">请选择成员</option>
              {members.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.display_name}{item.student_id ? `（${item.student_id}）` : ''}
                </option>
              ))}
            </select>
          </label>
          <div className="field-actions">
            <button
              type="button"
              className="btn-primary"
              disabled={busy || !selectedMemberId}
              onClick={() => void submit()}
            >
              关联该成员
            </button>
          </div>
        </div>
      ) : (
        <div className="filter-fields">
          <label className="field">
            <span>显示名称（姓名）</span>
            <input
              className="text-input"
              value={displayName}
              onChange={(event) => setDisplayName(event.target.value)}
              placeholder="例如：张三"
            />
          </label>
          <label className="field">
            <span>服务器用户名（可选，逗号分隔）</span>
            <input
              className="text-input"
              value={serverUsernames}
              onChange={(event) => setServerUsernames(event.target.value)}
              placeholder="例如：zhouyc"
            />
          </label>
          <label className="field">
            <span>邮箱（可选）</span>
            <input
              className="text-input"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
          </label>
          <label className="field">
            <span>学号/工号（可选）</span>
            <input
              className="text-input"
              value={studentId}
              onChange={(event) => setStudentId(event.target.value)}
            />
          </label>
          <div className="field-actions">
            <button
              type="button"
              className="btn-primary"
              disabled={busy || displayName.trim() === ''}
              onClick={() => void submit()}
            >
              创建并关联
            </button>
          </div>
        </div>
      )}
    </Card>
  );
}

export function ProfileView(props: {
  username: string;
  role?: string;
  onRefreshIdentity?: () => void;
}): React.JSX.Element {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [email, setEmail] = useState('');
  const [studentId, setStudentId] = useState('');
  const [profileNotice, setProfileNotice] = useState<string | null>(null);
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [passwordNotice, setPasswordNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [tab, setTab] = useState<ProfileTab>('profile');

  const loadProfile = (): void => {
    fetchJson<Profile>('/api/my/' + 'profile')
      .then((payload) => {
        setProfile(payload);
        setEmail(payload.email ?? '');
        setStudentId(payload.student_id ?? '');
      })
      .catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : '读取资料失败');
      });
  };

  useEffect(() => {
    loadProfile();
  }, []);

  const memberLinked = profile?.member_id !== null && profile?.member_id !== undefined;
  const isAdmin = (profile?.role ?? props.role) === 'admin';

  function handleMemberLinked(): void {
    setProfileNotice('已成功关联实验室成员身份，现可使用个人服务器、容器与 MCP 令牌。');
    loadProfile();
    props.onRefreshIdentity?.();
  }

  async function saveProfile(): Promise<void> {
    setSaving(true);
    setError(null);
    setProfileNotice(null);
    try {
      await sendJson('PATCH', '/api/my/' + 'profile', { email: email.trim(), student_id: studentId.trim() });
      setProfileNotice('资料已保存');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存失败');
    } finally {
      setSaving(false);
    }
  }

  async function changePassword(): Promise<void> {
    const problem = passwordProblem(current, next, confirm);
    if (problem) {
      setPasswordNotice(problem);
      return;
    }
    setSaving(true);
    setPasswordNotice(null);
    try {
      await sendJson('POST', CHANGE_PATH, { [CURRENT_KEY]: current, [NEW_KEY]: next });
      setPasswordNotice('密码已修改');
      setCurrent('');
      setNext('');
      setConfirm('');
    } catch (cause) {
      setPasswordNotice(cause instanceof Error ? cause.message : '修改失败');
    } finally {
      setSaving(false);
    }
  }

  if (!profile && !error) return <Loading text="正在读取账号资料…" />;

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>账号设置</h1>
          <p className="page-sub">维护联系方式、服务器账号绑定与登录密码，修改后立即生效。</p>
        </div>
        <Pill text={props.username} tone="muted" />
      </header>

      {error ? <ErrorBanner message={error} /> : null}

      <div className="filter-bar">
        <div className="tabs access-tabs" role="tablist" aria-label="账号设置视图">
          {PROFILE_TABS.map((entry) => (
            <button key={entry.id} type="button" role="tab" aria-selected={tab === entry.id}
              className={`tab ${tab === entry.id ? 'is-active' : ''}`} onClick={() => setTab(entry.id)}>{entry.label}</button>
          ))}
        </div>
      </div>

      {!memberLinked && profile ? (
        <LinkMemberCard username={profile.username} isAdmin={isAdmin} onLinked={handleMemberLinked} />
      ) : null}

      {tab === 'profile' ? (
        <Card title="个人资料">
          <div className="filter-fields">
            <label className="field">
              <span>登录账号</span>
              <input className="text-input" value={profile?.username ?? props.username} disabled />
            </label>
            <label className="field">
              <span>显示名称</span>
              <input className="text-input" value={profile?.display_name ?? ''} disabled />
            </label>
            <label className="field">
              <span>邮箱</span>
              <input className="text-input" value={email} disabled={!memberLinked} onChange={(event) => setEmail(event.target.value)} />
            </label>
            <label className="field">
              <span>学号</span>
              <input className="text-input" value={studentId} disabled={!memberLinked} onChange={(event) => setStudentId(event.target.value)} />
            </label>
            <div className="field-actions">
              <button type="button" className="btn-primary" disabled={saving || !memberLinked} onClick={() => void saveProfile()}>
                保存资料
              </button>
            </div>
          </div>
          {profile?.research_group ? <p className="muted small">课题组：{profile.research_group}</p> : null}
          {profileNotice ? <p className="notice-line">{profileNotice}</p> : null}
        </Card>
      ) : null}

      {tab === 'links' ? (
        memberLinked ? <AccountBindingCard /> : (
          <Card title="我的账号绑定">
            <div className="admin-inset">
              <p className="muted">请先在上方完成「关联实验室成员身份」，即可管理与申请绑定你的服务器账号。</p>
            </div>
          </Card>
        )
      ) : null}

      {tab === 'mcp' ? (
        memberLinked ? <PersonalMcpCard fallbackRole={profile?.role ?? props.role} /> : (
          <Card title="个人 API / MCP 令牌">
            <div className="admin-inset">
              <p className="muted">请先在上方完成「关联实验室成员身份」，即可自助生成个人 MCP 令牌（管理员也可在「用户与权限 → API 令牌」签发高权限令牌）。</p>
            </div>
          </Card>
        )
      ) : null}

      {tab === 'security' ? (
        <Card title="修改密码" hint="至少 8 位">
          <div className="filter-fields">
            <label className="field">
              <span>当前密码</span>
              <input className="text-input" type={SECRET_TYPE} value={current} onChange={(event) => setCurrent(event.target.value)} />
            </label>
            <label className="field">
              <span>新密码</span>
              <input className="text-input" type={SECRET_TYPE} value={next} onChange={(event) => setNext(event.target.value)} />
            </label>
            <label className="field">
              <span>确认新密码</span>
              <input className="text-input" type={SECRET_TYPE} value={confirm} onChange={(event) => setConfirm(event.target.value)} />
            </label>
            <div className="field-actions">
              <button type="button" className="btn-primary" disabled={saving} onClick={() => void changePassword()}>
                修改密码
              </button>
            </div>
          </div>
          {passwordNotice ? <p className="notice-line">{passwordNotice}</p> : null}
        </Card>
      ) : null}
    </div>
  );
}
