/** Users and permissions: platform accounts, lab members, account links and API tokens. */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Card, EmptyRow, ErrorBanner, Loading, Pill, StatCard } from '../components';
import { ApiRequestError, bridge, fetchJson, formatTime, hasBridge, postJson, sendJson } from '../bridge';
import { confirmAction } from '../confirm';
import {
  CredentialBanner,
  PasswordInput,
  validateLinuxAccountName,
  validateLinuxPassword,
  validatePlatformPassword,
  type OnboardingCredential,
} from '../password-utils';
import { McpSetupGuide, TokenRevealBanner } from './McpSetupGuide';
import type {
  AccessHostOption,
  AccessOptionsResponse,
  AccountLinkRow,
  ApiTokenRow,
  LifecycleRow,
  LinkRequestRow,
  MemberRow,
  UsersResponse,
  WebUserRow,
} from '../api-types';
import { identities, memberLabel, MembersTab } from './AccessMembers';
import { AccountAdminDialog } from './AccountAdminDialog';
import { BulkAccounts } from './BulkAccounts';
import { ContainerClaimsReview } from './ContainerBindings';
import {
  BatchExecutionTable,
  MemberProvisionDialog,
  ProvisionHostGrid,
  type BulkPlanBatch,
  type BulkPlanSkipped,
  type BulkProgress,
} from './MemberProvisionDialog';

type Tab = 'bulk' | 'accounts' | 'members' | 'links' | 'claims' | 'lifecycle' | 'tokens';

const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'accounts', label: '平台账号' },
  { id: 'members', label: '实验室成员' },
  { id: 'links', label: '账号匹配' },
  { id: 'claims', label: '容器认领' },
  { id: 'bulk', label: '批量账号' },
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

/** Friendly summary line for the reconcile result (instead of raw JSON). */
export function reconcileNotice(result?: {
  total?: unknown; auto?: unknown; unmatched?: unknown;
  conflict?: unknown; confirmed?: unknown; ignored?: unknown;
}): string {
  const n = (value: unknown): number => (Number.isFinite(Number(value)) ? Number(value) : 0);
  const parts = [
    `自动匹配 ${n(result?.auto)}`,
    `未匹配 ${n(result?.unmatched)}`,
    `冲突 ${n(result?.conflict)}`,
    `已确认 ${n(result?.confirmed)}`,
    `已忽略 ${n(result?.ignored)}`,
  ];
  return `已重新匹配（共 ${n(result?.total)} 条）：${parts.join(' · ')}`;
}

export function AccessView(props?: { currentUsername?: string | null }): React.JSX.Element {
  const currentUsername = props?.currentUsername ?? null;
  const [tab, setTab] = useState<Tab>('accounts');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingLinks, setPendingLinks] = useState(0);
  const [pendingClaims, setPendingClaims] = useState(0);

  const refreshPending = useCallback(() => {
    fetchJson<{ requests: unknown[] }>('/api/access/link-requests?status=pending')
      .then((payload) => setPendingLinks(payload.requests.length))
      .catch(() => undefined);
    fetchJson<{ claims: unknown[] }>('/api/containers/claims?status=pending')
      .then((payload) => setPendingClaims(payload.claims.length))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    refreshPending();
  }, [refreshPending, tab]);

  const badgeOf = (id: Tab): number => (id === 'links' ? pendingLinks : id === 'claims' ? pendingClaims : 0);

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>用户与权限</h1>
          <p className="page-sub">管理平台登录、成员档案、服务器账号开通与匹配、以及 API / MCP 令牌。</p>
        </div>
      </header>
      {error ? <ErrorBanner message={error} /> : null}
      {notice ? <p className="notice-line">{notice}</p> : null}
      <div className="filter-bar">
        <div className="tabs access-tabs">
          {TABS.map((item) => {
            const count = badgeOf(item.id);
            return (
              <button key={item.id} type="button" className={`tab ${tab === item.id ? 'is-active' : ''}`} onClick={() => { setTab(item.id); setNotice(null); setError(null); }}>
                {item.label}
                {count > 0 ? <em className="ll-tab-badge">{count > 99 ? '99+' : count}</em> : null}
              </button>
            );
          })}
        </div>
      </div>
      {tab === 'accounts' ? <AccountsTab currentUsername={currentUsername} onError={setError} onNotice={setNotice} /> : null}
      {tab === 'members' ? <MembersTab currentUsername={currentUsername} onNotice={setNotice} /> : null}
      {tab === 'links' ? <LinksTab onError={setError} onNotice={(msg) => { setNotice(msg); refreshPending(); }} /> : null}
      {tab === 'claims' ? <ContainerClaimsReview onError={setError} onNotice={(msg) => { setNotice(msg); refreshPending(); }} /> : null}
      {tab === 'bulk' ? <BulkAccounts /> : null}
      {tab === 'lifecycle' ? <LifecycleTab onError={setError} onNotice={setNotice} /> : null}
      {tab === 'tokens' ? <TokensTab onError={setError} onNotice={setNotice} /> : null}
    </div>
  );
}

function useMembers(onError: (message: string) => void): {
  members: MemberRow[];
  reload: () => void;
} {
  const [members, setMembers] = useState<MemberRow[]>([]);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let current = true;
    fetchJson<{ members: MemberRow[] }>('/api/access/members')
      .then(data => { if (current) setMembers(data.members); })
      .catch(cause => { if (current) onError(cause.message); });
    return () => { current = false; };
  }, [onError, version]);
  const reload = useCallback(() => setVersion((value) => value + 1), []);
  return { members, reload };
}

/** Comma-less Chinese list of every recorded server login for a member. */
export function memberServerNames(member: Pick<MemberRow, 'usernames'> | null | undefined): string {
  return (member?.usernames ?? []).join('、');
}

/** Splits "zhangs, lisi" / "zhangs、lisi" into unique server login names. */
export function parseServerNames(value: string): string[] {
  return Array.from(new Set(value.split(/[,，;；、\s]+/).map((item) => item.trim()).filter(Boolean)));
}

function AccountsTab(props: {
  currentUsername: string | null;
  onError: (v: string | null) => void;
  onNotice: (v: string | null) => void;
}): React.JSX.Element {
  const [rows, setRows] = useState<WebUserRow[] | null>(null);
  const [hosts, setHosts] = useState<AccessHostOption[]>([]);
  const [writeEnabled, setWriteEnabled] = useState(false);
  const [serverUrl, setServerUrl] = useState('');
  const [query, setQuery] = useState('');
  const [roleFilter, setRoleFilter] = useState<'all' | 'admin' | 'operator' | 'viewer'>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'disabled'>('all');
  const [credential, setCredential] = useState<OnboardingCredential | null>(null);
  const [provisioning, setProvisioning] = useState<MemberRow | null>(null);
  const [deleting, setDeleting] = useState<{ user: WebUserRow; member: MemberRow | null } | null>(null);
  const [deleteMemberToo, setDeleteMemberToo] = useState(false);

  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<WebUserRow | null>(null);
  const [disabled, setDisabled] = useState(false);
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [serverNames, setServerNames] = useState('');
  const [secret, setSecret] = useState('');
  const [role, setRole] = useState('viewer');
  const [scope, setScope] = useState('self');
  const [member, setMember] = useState('');
  const [expires, setExpires] = useState('');
  const [memberIdentity, setMemberIdentity] = useState('');
  const [researchGroup, setResearchGroup] = useState('');
  const [cohort, setCohort] = useState('');
  const [email, setEmail] = useState('');
  // Optional one-stop server account provisioning during account creation.
  const [selectedHosts, setSelectedHosts] = useState<string[]>([]);
  const [linuxAccount, setLinuxAccount] = useState('');
  const [linuxAccountTouched, setLinuxAccountTouched] = useState(false);
  const [withDocker, setWithDocker] = useState(true);
  const [withData, setWithData] = useState(true);
  const [onboardBatch, setOnboardBatch] = useState<BulkPlanBatch | null>(null);
  const [onboardProgress, setOnboardProgress] = useState<BulkProgress | null>(null);
  const [onboardSubmitted, setOnboardSubmitted] = useState(false);
  const [onboardPolling, setOnboardPolling] = useState(false);
  const [onboardCred, setOnboardCred] = useState<OnboardingCredential | null>(null);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { members, reload: reloadMembers } = useMembers(props.onError);

  const load = (): void => {
    fetchJson<{ users: WebUserRow[] }>('/api/access/users')
      .then((payload) => setRows(payload.users))
      .catch((cause: unknown) => props.onError(cause instanceof Error ? cause.message : '读取账号失败'));
    fetchJson<AccessOptionsResponse>('/api/access/options')
      .then((opts) => {
        setHosts(opts.hosts ?? []);
        setWriteEnabled(opts.write_enabled === true);
      })
      .catch(() => undefined);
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

  useEffect(() => {
    if (!onboardBatch || !onboardPolling) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const path = '/api/users/bulk/status?batch_id=' + encodeURIComponent(onboardBatch.batch_id);
    async function poll(): Promise<void> {
      try {
        const next = await fetchJson<BulkProgress>(path);
        if (stopped) return;
        setOnboardProgress(next);
        if (next.finished_at || !next.started_at) {
          setOnboardPolling(false);
          const okHosts = next.items.filter((item) => item.job?.ok === true).map((item) => item.host);
          setOnboardCred((prev) => prev ? {
            ...prev,
            title: okHosts.length > 0
              ? `已创建平台账号并开通 ${okHosts.length} 台服务器`
              : '平台账号已创建（服务器开通未全部成功）',
            hosts: okHosts,
          } : prev);
          load();
          reloadMembers();
        } else {
          timer = setTimeout(() => void poll(), 1200);
        }
      } catch (cause) {
        if (!stopped) {
          setError(cause instanceof Error ? cause.message : '读取开通进度失败');
          setOnboardPolling(false);
        }
      }
    }
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onboardBatch, onboardPolling]);

  function edit(row: WebUserRow | null): void {
    const bound = members.find((item) => item.id === row?.member_id) ?? null;
    setEditing(row);
    setUsername(row?.username ?? '');
    setDisplayName(bound?.display_name ?? '');
    setServerNames(memberServerNames(bound));
    setSecret('');
    setRole(row?.role ?? 'viewer');
    setScope(row?.scope ?? 'self');
    setMember(row?.member_id ? String(row.member_id) : '');
    setExpires(row?.expires_at ?? '');
    setDisabled(Boolean(row?.disabled));
    setMemberIdentity('');
    setResearchGroup('');
    setCohort('');
    setEmail('');
    setSelectedHosts([]);
    setLinuxAccount('');
    setLinuxAccountTouched(false);
    setWithDocker(true);
    setWithData(true);
    setOnboardBatch(null);
    setOnboardProgress(null);
    setOnboardSubmitted(false);
    setOnboardPolling(false);
    setOnboardCred(null);
    setError('');
    setOpen(true);
  }

  function closeEditor(): void {
    if (onboardCred) setCredential(onboardCred);
    setOpen(false);
    setSecret('');
    setOnboardBatch(null);
    setOnboardProgress(null);
    setOnboardSubmitted(false);
    setOnboardPolling(false);
    setOnboardCred(null);
  }

  const wantProvision = !editing && selectedHosts.length > 0;
  const effectiveLinuxAccount = (linuxAccountTouched ? linuxAccount : username.trim().toLowerCase()).trim();
  const linuxAccountIssue = wantProvision ? validateLinuxAccountName(effectiveLinuxAccount) : null;
  const passwordIssue = secret
    ? (wantProvision ? validateLinuxPassword(secret) : validatePlatformPassword(secret))
    : null;
  const canSave = !busy
    && Boolean(username.trim())
    && (Boolean(editing) || Boolean(secret))
    && passwordIssue === null
    && linuxAccountIssue === null;

  async function save(): Promise<void> {
    setBusy(true);
    setError('');
    props.onError(null);
    try {
      const names = parseServerNames(serverNames);
      if (wantProvision && effectiveLinuxAccount && !names.includes(effectiveLinuxAccount)) {
        names.unshift(effectiveLinuxAccount);
      }
      const body: Record<string, unknown> = {
        role,
        scope,
        expires_at: expires || null,
        member_id: member ? Number(member) : null,
      };
      if (!editing || member) {
        body.display_name = displayName.trim() || username.trim();
        body.server_usernames = names;
      }
      if (!editing && !member) {
        if (memberIdentity) body.identity = memberIdentity;
        if (researchGroup.trim()) body.research_group = researchGroup.trim();
        if (cohort.trim()) body.cohort = cohort.trim();
        if (email.trim()) body.email = email.trim();
      }
      if (secret) body['pass' + 'word'] = secret;
      let conflicts: string[] = [];
      if (editing) {
        const saved = await sendJson<{ conflicts?: string[] }>('PATCH', '/api/access/users/' + editing.id, { ...body, disabled });
        conflicts = saved?.conflicts ?? [];
        const warn = conflicts.length > 0 ? `；以下用户名已被其他成员占用，未写入：${conflicts.join('、')}` : '';
        props.onNotice('已保存平台账号 ' + (displayName.trim() || username.trim()) + warn);
        setOpen(false);
        setSecret('');
        load();
        reloadMembers();
        return;
      }

      const created = await postJson<{ user: WebUserRow; conflicts?: string[] }>('/api/access/users', {
        ...body,
        username: username.trim(),
      });
      conflicts = created?.conflicts ?? [];
      const warn = conflicts.length > 0 ? `；以下用户名已被其他成员占用，未写入：${conflicts.join('、')}` : '';
      props.onNotice('已创建平台账号 ' + (displayName.trim() || username.trim()) + warn);
      load();
      reloadMembers();

      const baseCred: OnboardingCredential = {
        title: `已创建平台账号「${username.trim()}」`,
        displayName: displayName.trim() || username.trim(),
        platformUrl: serverUrl || undefined,
        loginUsername: username.trim(),
        platformPassword: secret,
        serverAccount: wantProvision ? effectiveLinuxAccount : undefined,
        serverPassword: wantProvision ? secret : undefined,
      };

      if (!wantProvision || !created.user.member_id) {
        setCredential(baseCred);
        setOpen(false);
        setSecret('');
        return;
      }

      // Immediately generate the server-account provisioning plan for the chosen hosts.
      setOnboardCred(baseCred);
      const overrides: Record<string, string> = {};
      for (const h of selectedHosts) overrides[`${created.user.member_id}:${h}`] = effectiveLinuxAccount;
      try {
        const plan = await postJson<BulkPlanBatch>('/api/users/bulk/plan', {
          operation: 'create',
          host_names: selectedHosts,
          member_ids: [created.user.member_id],
          password: secret,
          with_docker: withDocker,
          with_data: withData,
          username_overrides: overrides,
        });
        setOnboardBatch(plan);
        setOnboardProgress(null);
        setOnboardSubmitted(false);
      } catch (planErr) {
        const detail = planErr instanceof ApiRequestError
          ? (() => {
              const skipped = (planErr.payload as { skipped?: BulkPlanSkipped[] } | null)?.skipped;
              return Array.isArray(skipped) && skipped.length > 0
                ? `（${skipped.map((s) => `${s.host ?? ''}: ${s.reason}`).join('；')}）`
                : '';
            })()
          : '';
        setCredential(baseCred);
        setOpen(false);
        setSecret('');
        props.onError(`平台账号已创建成功，但生成服务器开通计划失败：${(planErr as Error).message}${detail}。可点击该行「开通主机」稍后重试。`);
      }
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function executeOnboardBatch(): Promise<void> {
    if (!onboardBatch || onboardSubmitted) return;
    const runnable = onboardBatch.plans.filter((p) => !p.blocked).length;
    if (runnable === 0) return;
    setBusy(true);
    setOnboardSubmitted(true);
    setError('');
    try {
      await postJson('/api/users/bulk/execute', { batch_id: onboardBatch.batch_id });
      setOnboardPolling(true);
    } catch (cause) {
      setOnboardSubmitted(false);
      setError(cause instanceof Error ? cause.message : '启动服务器开通任务失败');
    } finally {
      setBusy(false);
    }
  }

  async function toggleDisable(row: WebUserRow, bound: MemberRow | null): Promise<void> {
    const nextDisabled = !row.disabled;
    const tokenNote = nextDisabled && (bound?.token_count ?? 0) > 0
      ? `\n将同时吊销该成员名下的 ${bound?.token_count} 个 API / MCP 令牌。`
      : '';
    if (!(await confirmAction({
      title: nextDisabled ? '停用平台账号' : '启用平台账号',
      message: nextDisabled
        ? `确定停用平台账号「${row.username}」？停用后将立即终止该账号会话并禁止登录。${tokenNote}`
        : `确定重新启用平台账号「${row.username}」？`,
      confirmLabel: nextDisabled ? '确认停用' : '确认启用',
      danger: nextDisabled,
    }))) return;
    props.onError(null);
    try {
      await sendJson('PATCH', `/api/access/users/${row.id}`, { disabled: nextDisabled });
      props.onNotice(nextDisabled ? `已停用账号 ${row.username}` : `已启用账号 ${row.username}`);
      load();
      reloadMembers();
    } catch (cause) {
      props.onError(cause instanceof Error ? cause.message : '更新账号状态失败');
    }
  }

  async function confirmDeleteUser(): Promise<void> {
    if (!deleting) return;
    setBusy(true);
    props.onError(null);
    try {
      await sendJson('DELETE', `/api/access/users/${deleting.user.id}`, {
        delete_member: deleteMemberToo && Boolean(deleting.member),
      });
      props.onNotice(
        `已删除平台账号 ${deleting.user.username}`
        + (deleteMemberToo && deleting.member ? `及成员档案 ${deleting.member.display_name}` : ''),
      );
      setDeleting(null);
      load();
      reloadMembers();
    } catch (cause) {
      props.onError(cause instanceof Error ? cause.message : '删除账号失败');
    } finally {
      setBusy(false);
    }
  }

  const filtered = useMemo(() => {
    if (!rows) return [];
    const needle = query.trim().toLowerCase();
    return rows.filter((row) => {
      if (roleFilter !== 'all' && row.role !== roleFilter) return false;
      if (statusFilter === 'active' && row.disabled) return false;
      if (statusFilter === 'disabled' && !row.disabled) return false;
      if (!needle) return true;
      const bound = members.find((item) => item.id === row.member_id) ?? null;
      return [
        row.username,
        bound?.display_name ?? '',
        ...(bound?.usernames ?? []),
        ...(bound?.linked_hosts ?? []).map((h) => h.host_name),
      ].join(' ').toLowerCase().includes(needle);
    });
  }, [rows, members, query, roleFilter, statusFilter]);

  if (rows === null) return <Loading text="正在读取平台账号…" />;
  const disabledCount = rows.filter((row) => row.disabled).length;
  const onboardFinished = Boolean(onboardProgress?.finished_at);
  const onboardRunnable = onboardBatch ? onboardBatch.plans.filter((p) => !p.blocked).length : 0;

  return (
    <>
      <div className="stat-grid">
        <button
          type="button"
          className={`stat-card-btn${roleFilter === 'admin' && statusFilter === 'all' ? ' is-active' : ''}`}
          onClick={() => { setRoleFilter((cur) => (cur === 'admin' ? 'all' : 'admin')); setStatusFilter('all'); }}
        >
          <StatCard label="管理员" value={String(rows.filter((row) => row.role === 'admin').length)} />
        </button>
        <button
          type="button"
          className={`stat-card-btn${roleFilter === 'operator' && statusFilter === 'all' ? ' is-active' : ''}`}
          onClick={() => { setRoleFilter((cur) => (cur === 'operator' ? 'all' : 'operator')); setStatusFilter('all'); }}
        >
          <StatCard label="运维" value={String(rows.filter((row) => row.role === 'operator').length)} />
        </button>
        <button
          type="button"
          className={`stat-card-btn${roleFilter === 'viewer' && statusFilter === 'all' ? ' is-active' : ''}`}
          onClick={() => { setRoleFilter((cur) => (cur === 'viewer' ? 'all' : 'viewer')); setStatusFilter('all'); }}
        >
          <StatCard label="成员" value={String(rows.filter((row) => row.role === 'viewer').length)} />
        </button>
        <button
          type="button"
          className={`stat-card-btn${statusFilter === 'disabled' ? ' is-active' : ''}`}
          onClick={() => { setStatusFilter((cur) => (cur === 'disabled' ? 'all' : 'disabled')); setRoleFilter('all'); }}
        >
          <StatCard label="已停用账号" value={String(disabledCount)} tone={disabledCount ? 'warn' : 'default'} />
        </button>
      </div>

      {credential ? <CredentialBanner credential={credential} onDismiss={() => setCredential(null)} /> : null}

      <Card
        title={`平台账号 · ${filtered.length}${filtered.length !== rows.length ? ` / ${rows.length}` : ''} 个`}
        action={
          <div className="page-actions">
            <select
              className="text-input"
              aria-label="按角色筛选"
              value={roleFilter}
              onChange={(e) => setRoleFilter(e.target.value as 'all' | 'admin' | 'operator' | 'viewer')}
            >
              <option value="all">全部角色</option>
              <option value="admin">管理员</option>
              <option value="operator">运维</option>
              <option value="viewer">成员</option>
            </select>
            <select
              className="text-input"
              aria-label="按状态筛选"
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as 'all' | 'active' | 'disabled')}
            >
              <option value="all">全部状态</option>
              <option value="active">正常</option>
              <option value="disabled">已停用</option>
            </select>
            <input
              className="text-input"
              type="search"
              placeholder="搜索登录名、姓名或主机…"
              aria-label="搜索平台账号"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <button type="button" className="btn-primary" onClick={() => edit(null)}>新建账号</button>
          </div>
        }
      >
        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th>登录名</th>
                <th>姓名</th>
                <th>服务器用户名</th>
                <th>角色</th>
                <th>范围</th>
                <th>状态</th>
                <th>最后登录</th>
                <th className="col-actions">操作</th>
              </tr>
            </thead>
            <tbody>
              {filtered.length === 0 ? <EmptyRow colSpan={8} text="没有符合条件的平台账号" /> : filtered.map((row) => {
                const bound = members.find((item) => item.id === row.member_id) ?? null;
                const names = bound?.usernames ?? [];
                const linkedHosts = bound?.linked_hosts ?? [];
                const isSelf = Boolean(props.currentUsername && row.username === props.currentUsername);
                return (
                  <tr key={row.id}>
                    <td>
                      <span className="account-name">
                        <b aria-hidden="true">{Array.from(row.username)[0]?.toUpperCase()}</b>
                        {row.username}
                        {isSelf ? <Pill text="当前" tone="muted" /> : null}
                      </span>
                      {row.expires_at && <span className="cell-note">{row.expires_at} 到期</span>}
                    </td>
                    <td>{bound?.display_name ?? '—'}</td>
                    <td title={linkedHosts.length > 0 ? linkedHosts.map((h) => `${h.host_name}:${h.username}`).join('、') : undefined}>
                      {names.length > 0 ? names.join('、') : '—'}
                      {linkedHosts.length > 0 ? (
                        <span className="cell-note">已开通 {linkedHosts.length} 台：{linkedHosts.map((h) => h.host_name).join('、')}</span>
                      ) : null}
                    </td>
                    <td>{roleLabel(row.role)}</td>
                    <td>{row.scope === 'self' ? '本人主机' : '全部'}</td>
                    <td>{row.disabled ? <Pill text="已停用" tone="danger" /> : <Pill text="正常" tone="ok" />}</td>
                    <td title={row.last_login_at ?? ''}>{formatTime(row.last_login_at)}</td>
                    <td className="cell-actions">
                      {bound && bound.status !== 'disabled' ? (
                        <button type="button" className="btn-link" onClick={() => setProvisioning(bound)}>开通主机</button>
                      ) : null}
                      <button type="button" className="btn-link" onClick={() => edit(row)}>编辑</button>
                      <button
                        type="button"
                        className="btn-link"
                        disabled={isSelf}
                        title={isSelf ? '不能停用当前正在登录的账号' : undefined}
                        onClick={() => void toggleDisable(row, bound)}
                      >
                        {row.disabled ? '启用' : '停用'}
                      </button>
                      <button
                        type="button"
                        className="btn-link btn-link-danger"
                        disabled={isSelf}
                        title={isSelf ? '不能删除当前正在登录的账号' : undefined}
                        onClick={() => { setDeleteMemberToo(false); setDeleting({ user: row, member: bound }); }}
                      >
                        删除
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>

      {open ? (
        <div className="modal-backdrop" role="dialog" aria-label={editing ? '编辑平台账号' : '新建平台账号'}>
          <div className={`modal${!editing ? ' modal-wide' : ''}`}>
            <div className="modal-head">
              <div>
                <h2>{onboardBatch ? `开通服务器账号 · ${displayName.trim() || username.trim()}` : editing ? '编辑平台账号' : '新建平台账号'}</h2>
                {onboardBatch ? (
                  <p className="modal-sub">平台账号「{username.trim()}」已创建成功，确认下方计划后立即在所选服务器开通 Linux 账号。</p>
                ) : null}
              </div>
              <button type="button" className="btn-link" disabled={busy || onboardPolling} onClick={closeEditor}>关闭</button>
            </div>

            {onboardBatch ? (
              <div className="admin-stack">
                {onboardFinished && onboardCred ? (
                  <CredentialBanner credential={onboardCred} onDismiss={() => setOnboardCred(null)} />
                ) : null}
                <BatchExecutionTable batch={onboardBatch} progress={onboardProgress} submitted={onboardSubmitted} />
                {error && <ErrorBanner message={error} />}
                <div className="modal-actions">
                  {!onboardFinished ? (
                    <button type="button" className="btn-secondary" disabled={busy || onboardPolling} onClick={closeEditor}>
                      {onboardSubmitted ? '后台继续并关闭' : '暂不开通，稍后再说'}
                    </button>
                  ) : null}
                  {!onboardSubmitted ? (
                    <button
                      type="button"
                      className="btn-primary"
                      disabled={busy || onboardRunnable === 0}
                      onClick={() => void executeOnboardBatch()}
                    >
                      确认开通 {onboardRunnable} 台主机
                    </button>
                  ) : null}
                  {onboardFinished ? (
                    <button type="button" className="btn-primary" onClick={closeEditor}>完成</button>
                  ) : null}
                </div>
              </div>
            ) : (
              <>
                <div className="form-grid">
                  <label className="field">
                    <span>登录名（平台登录用）</span>
                    <input
                      className="text-input"
                      readOnly={!!editing}
                      placeholder="如 zhangsan"
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                    />
                  </label>
                  {!editing || member ? (
                    <>
                      <label className="field">
                        <span>姓名（中文）</span>
                        <input
                          className="text-input"
                          placeholder="如 张三"
                          value={displayName}
                          onChange={(e) => setDisplayName(e.target.value)}
                        />
                      </label>
                      <label className="field">
                        <span>服务器用户名</span>
                        <input
                          className="text-input"
                          placeholder="如 zhangs、lisi；多个用顿号或逗号分隔"
                          value={serverNames}
                          onChange={(e) => setServerNames(e.target.value)}
                        />
                      </label>
                    </>
                  ) : null}
                  <label className="field field-span-2">
                    <span>
                      {editing
                        ? '新密码（留空保留）'
                        : wantProvision
                          ? '初始密码（平台与服务器共用，≥12 位 ASCII）'
                          : '初始密码（≥8 位，可点右侧随机生成）'}
                    </span>
                    <PasswordInput
                      value={secret}
                      onChange={setSecret}
                      mode={wantProvision ? 'linux' : 'platform'}
                      disabled={busy}
                      ariaLabel={editing ? '新密码' : '初始密码'}
                    />
                  </label>
                  <label className="field">
                    <span>角色</span>
                    <select
                      className="text-input"
                      value={role}
                      onChange={(e) => { setRole(e.target.value); setScope(e.target.value === 'viewer' ? 'self' : 'all'); }}
                    >
                      <option value="viewer">成员</option>
                      <option value="operator">运维</option>
                      <option value="admin">管理员</option>
                    </select>
                  </label>
                  <label className="field">
                    <span>可见范围</span>
                    <select className="text-input" value={scope} disabled={role === 'viewer'} onChange={(e) => setScope(e.target.value)}>
                      <option value="self">本人主机</option>
                      <option value="all">全部主机</option>
                    </select>
                  </label>
                  <label className="field">
                    <span>到期日（可选）</span>
                    <input className="text-input" type="date" value={expires} onChange={(e) => setExpires(e.target.value)} />
                  </label>
                  <label className="field">
                    <span>绑定成员</span>
                    <select
                      className="text-input"
                      value={member}
                      onChange={(e) => {
                        setMember(e.target.value);
                        const picked = members.find((item) => String(item.id) === e.target.value);
                        if (picked) {
                          setDisplayName(picked.display_name);
                          setServerNames(memberServerNames(picked));
                        }
                      }}
                    >
                      <option value="">{editing ? '解除绑定' : '自动创建新成员'}</option>
                      {members.filter((m) => m.id === editing?.member_id || (!m.login_username && m.status === 'active')).map((m) =>
                        <option key={m.id} value={m.id}>{memberLabel(m)}</option>,
                      )}
                    </select>
                  </label>
                  {editing && (
                    <label className="check-inline">
                      <input
                        type="checkbox"
                        checked={disabled}
                        disabled={Boolean(props.currentUsername && editing.username === props.currentUsername)}
                        onChange={(e) => setDisabled(e.target.checked)}
                      />
                      停用平台登录
                    </label>
                  )}
                </div>

                {editing && !member ? (
                  <p className="muted small" style={{ margin: 0 }}>
                    当前已选择解除成员绑定，保存后将不再同步姓名与服务器用户名。
                  </p>
                ) : null}

                {!editing && !member ? (
                  <details className="form-advanced">
                    <summary>成员档案补充信息（可选：身份、课题组、年级、邮箱）</summary>
                    <div className="form-grid">
                      <label className="field">
                        <span>身份</span>
                        <select className="text-input" value={memberIdentity} onChange={(e) => setMemberIdentity(e.target.value)}>
                          <option value="">未指定</option>
                          {Object.entries(identities).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                        </select>
                      </label>
                      <label className="field">
                        <span>课题组</span>
                        <input className="text-input" value={researchGroup} onChange={(e) => setResearchGroup(e.target.value)} />
                      </label>
                      <label className="field">
                        <span>年级</span>
                        <input className="text-input" placeholder="如 2025" value={cohort} onChange={(e) => setCohort(e.target.value)} />
                      </label>
                      <label className="field">
                        <span>邮箱</span>
                        <input className="text-input" value={email} onChange={(e) => setEmail(e.target.value)} />
                      </label>
                    </div>
                  </details>
                ) : null}

                {!editing ? (
                  <div className="provision-section">
                    <div className="dialog-subtitle">同时开通服务器账号（可选）</div>
                    <ProvisionHostGrid
                      hosts={hosts}
                      writeEnabled={writeEnabled}
                      selected={selectedHosts}
                      onChange={setSelectedHosts}
                      disabled={busy}
                    />
                    {wantProvision ? (
                      <>
                        <div className="form-grid">
                          <label className="field">
                            <span>服务器 Linux 账号名</span>
                            <input
                              className="text-input"
                              value={effectiveLinuxAccount}
                              placeholder="如 zhangsan（仅小写字母/数字/_/-）"
                              spellCheck={false}
                              onChange={(e) => { setLinuxAccount(e.target.value); setLinuxAccountTouched(true); }}
                            />
                            {linuxAccountIssue ? <span className="pwd-hint is-error">{linuxAccountIssue}</span> : null}
                          </label>
                          <div className="field">
                            <span>服务器初始化选项</span>
                            <div className="page-actions" style={{ minHeight: 30 }}>
                              <label className="check-inline">
                                <input type="checkbox" checked={withDocker} onChange={(e) => setWithDocker(e.target.checked)} />
                                加入 docker 组
                              </label>
                              <label className="check-inline">
                                <input type="checkbox" checked={withData} onChange={(e) => setWithData(e.target.checked)} />
                                创建 /data 目录
                              </label>
                            </div>
                          </div>
                        </div>
                        <p className="muted small" style={{ margin: 0 }}>
                          创建平台账号后会自动预览所选 {selectedHosts.length} 台主机的开通计划（使用与平台相同的初始密码），确认后立即执行并自动绑定。
                        </p>
                      </>
                    ) : null}
                  </div>
                ) : null}

                <p className="muted small" style={{ margin: 0 }}>
                  登录名用于平台登录；姓名用于显示；服务器用户名用于匹配各主机上的 Linux 账号，保存后会自动匹配一次。
                  {!editing ? ' 新账号首次登录需要修改密码。' : ''}
                </p>
                {error && <ErrorBanner message={error} />}
                <div className="modal-actions">
                  <button type="button" className="btn-secondary" disabled={busy} onClick={closeEditor}>取消</button>
                  <button type="button" className="btn-primary" disabled={!canSave} onClick={() => void save()}>
                    {editing
                      ? '保存修改'
                      : wantProvision
                        ? `创建账号并开通 ${selectedHosts.length} 台主机`
                        : '创建账号'}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      ) : null}

      {provisioning ? (
        <MemberProvisionDialog
          member={provisioning}
          initialHosts={hosts}
          initialWriteEnabled={writeEnabled}
          onClose={() => setProvisioning(null)}
          onChanged={(message) => { props.onNotice(message); load(); reloadMembers(); }}
        />
      ) : null}

      {deleting ? (
        <div className="modal-backdrop" role="dialog" aria-label="删除平台账号">
          <div className="modal confirm-modal">
            <div className="modal-head">
              <h2>删除平台账号 · {deleting.user.username}</h2>
              <button type="button" className="btn-link" disabled={busy} onClick={() => setDeleting(null)}>关闭</button>
            </div>
            <div className="impact-box">
              <strong>删除说明</strong>
              <ul>
                <li>该账号将立即无法登录平台，在线会话失效。</li>
                {deleting.member ? (
                  <>
                    <li>关联成员：{deleting.member.display_name}（已绑定 {deleting.member.account_count ?? 0} 台主机）</li>
                    {(deleting.member.token_count ?? 0) > 0 ? (
                      <li>将同步吊销 {deleting.member.token_count} 个关联 API / MCP 令牌</li>
                    ) : null}
                  </>
                ) : (
                  <li>未绑定实验室成员档案</li>
                )}
              </ul>
            </div>
            {deleting.member ? (
              <label className="check-inline">
                <input
                  type="checkbox"
                  checked={deleteMemberToo}
                  onChange={(e) => setDeleteMemberToo(e.target.checked)}
                />
                同时删除关联的成员档案「{deleting.member.display_name}」及别名
              </label>
            ) : null}
            <div className="modal-actions">
              <button type="button" className="btn-secondary" disabled={busy} onClick={() => setDeleting(null)}>取消</button>
              <button type="button" className="btn-danger" disabled={busy} onClick={() => void confirmDeleteUser()}>确认删除</button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}

function LinksTab(props: { onError: (v: string | null) => void; onNotice: (v: string | null) => void }): React.JSX.Element {
  const [rows, setRows] = useState<AccountLinkRow[] | null>(null);
  const [counts, setCounts] = useState<LinkCounts | null>(null);
  const [status, setStatus] = useState<LinkStatusFilter>('attention');
  const [hostFilter, setHostFilter] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const [hosts, setHosts] = useState<string[]>([]);
  const [target, setTarget] = useState<AccountLinkRow | null>(null);
  const { members: allMembers } = useMembers(props.onError);
  const members = allMembers.filter(row => row.status === 'active');
  const [memberId, setMemberId] = useState('');
  const [busy, setBusy] = useState(false);
  const [bindError, setBindError] = useState('');
  const [fleet, setFleet] = useState<UsersResponse | null>(null);
  const [provision, setProvision] = useState<{ host: string; account: string } | null>(null);
  const [requests, setRequests] = useState<LinkRequestRow[]>([]);
  const [selectedRequests, setSelectedRequests] = useState<number[]>([]);
  const [batchBusy, setBatchBusy] = useState(false);

  const loadRequests = (): void => {
    fetchJson<{ requests: LinkRequestRow[] }>('/api/access/link-requests?status=pending')
      .then((payload) => {
        setRequests(payload.requests);
        const ids = new Set(payload.requests.map((r) => r.id));
        setSelectedRequests((prev) => prev.filter((id) => ids.has(id)));
      })
      .catch(() => undefined);
  };
  useEffect(loadRequests, []);
  useEffect(() => {
    fetchJson<{ hosts: Array<{ name: string }> }>('/api/access/options')
      .then((payload) => setHosts(payload.hosts.map((row) => row.name).sort()))
      .catch(() => undefined);
  }, []);

  async function decideRequest(id: number, action: 'approve' | 'reject'): Promise<void> {
    try {
      await postJson(`/api/access/link-requests/${id}/${action}`, {});
      props.onNotice(action === 'approve' ? '已批准绑定申请' : '已驳回绑定申请');
      loadRequests();
      load();
    } catch (cause) {
      props.onError(cause instanceof Error ? cause.message : '处理申请失败');
    }
  }

  async function decideRequestsBulk(action: 'approve' | 'reject'): Promise<void> {
    if (selectedRequests.length === 0 || batchBusy) return;
    if (action === 'reject' && !(await confirmAction({
      title: '批量驳回绑定申请',
      message: `确定批量驳回所选的 ${selectedRequests.length} 条服务器账号绑定申请？`,
      confirmLabel: '批量驳回',
      danger: true,
    }))) return;
    setBatchBusy(true);
    let ok = 0;
    const failed: string[] = [];
    for (const id of selectedRequests) {
      try {
        await postJson(`/api/access/link-requests/${id}/${action}`, {});
        ok += 1;
      } catch (cause) {
        failed.push(`#${id}：${cause instanceof Error ? cause.message : '失败'}`);
      }
    }
    setBatchBusy(false);
    setSelectedRequests([]);
    if (ok > 0) {
      const label = action === 'approve' ? '批准' : '驳回';
      props.onNotice(`已批量${label} ${ok} 条绑定申请${failed.length > 0 ? `（${failed.length} 条失败）` : ''}`);
    }
    if (failed.length > 0) {
      props.onError(`部分申请处理失败：${failed.slice(0, 3).join('；')}`);
    }
    loadRequests();
    load();
  }

  function openProvision(row: AccountLinkRow): void {
    if (!fleet) {
      fetchJson<UsersResponse>('/api/users')
        .then((payload) => setFleet(payload))
        .catch((cause: unknown) => props.onError(cause instanceof Error ? cause.message : '读取主机清单失败'));
    }
    setProvision({ host: row.host_name, account: row.username });
  }

  async function bind(): Promise<void> {
    if (!target || !memberId) return;
    setBusy(true);
    try {
      await postJson('/api/access/links', { host_name: target.host_name, username: target.username, member_id: Number(memberId) });
      setTarget(null);
      props.onNotice('已绑定 ' + target.host_name + ' / ' + target.username);
      load();
    } catch (e) { setBindError((e as Error).message); } finally { setBusy(false); }
  }

  const load = (): void => {
    fetchJson<{ links: AccountLinkRow[]; counts?: LinkCounts }>(
      `/api/access/links?status=${encodeURIComponent(status)}${hostFilter ? `&host=${encodeURIComponent(hostFilter)}` : ''}`,
    )
      .then((payload) => { setRows(payload.links); if (payload.counts) setCounts(payload.counts); })
      .catch((cause: unknown) => props.onError(cause instanceof Error ? cause.message : '读取匹配失败'));
  };
  useEffect(load, [status, hostFilter]);
  useEffect(() => { setPage(0); }, [status, hostFilter, query]);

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
      const result = await postJson<{ result?: Parameters<typeof reconcileNotice>[0] }>('/api/access/links/reconcile');
      props.onNotice(reconcileNotice(result.result)); load();
    } catch (cause) {
      props.onError(cause instanceof Error ? cause.message : '重新匹配失败');
    }
  }

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return rows ?? [];
    return (rows ?? []).filter((row) => [row.host_name, row.username, row.display_name, row.member_id]
      .some((value) => String(value ?? '').toLowerCase().includes(needle)));
  }, [rows, query]);
  const pages = Math.max(1, Math.ceil(filtered.length / LINK_PAGE_SIZE));
  const current = Math.min(page, pages - 1);
  const visible = filtered.slice(current * LINK_PAGE_SIZE, (current + 1) * LINK_PAGE_SIZE);
  const countOf = (id: LinkStatusFilter): number => {
    if (!counts) return 0;
    if (id === 'attention') return (counts.unmatched ?? 0) + (counts.conflict ?? 0);
    if (id === 'all') return counts.total ?? 0;
    return counts[id] ?? 0;
  };

  return (
    <Card title="服务器账号匹配" hint="扫描到新账号或成员变更后会自动匹配，只有待处理项需要人工确认"
      action={<div className="page-actions">
        <select className="text-input" value={hostFilter} onChange={(e) => setHostFilter(e.target.value)} aria-label="按主机筛选">
          <option value="">全部主机</option>
          {hosts.map((name) => <option key={name} value={name}>{name}</option>)}
        </select>
        <button type="button" className="btn-secondary" onClick={() => void reconcile()}>重新匹配</button>
      </div>}>
      {requests.length > 0 ? (
        <div className="admin-inset" style={{ marginBottom: 12 }}>
          <div className="bulk-review-bar">
            <p className="muted" style={{ margin: 0 }}>
              成员提交的绑定申请 · 待处理 <strong>{requests.length}</strong> 条
              {selectedRequests.length > 0 ? ` · 已选 ${selectedRequests.length} 条` : ''}
            </p>
            <div className="page-actions">
              <button
                type="button"
                className="btn-primary"
                disabled={batchBusy || selectedRequests.length === 0}
                onClick={() => void decideRequestsBulk('approve')}
              >
                批量批准{selectedRequests.length > 0 ? `（${selectedRequests.length}）` : ''}
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={batchBusy || selectedRequests.length === 0}
                onClick={() => void decideRequestsBulk('reject')}
              >
                批量驳回
              </button>
            </div>
          </div>
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th style={{ width: 34 }}>
                    <input
                      type="checkbox"
                      aria-label="全选待处理申请"
                      checked={requests.length > 0 && selectedRequests.length === requests.length}
                      onChange={(e) => setSelectedRequests(e.target.checked ? requests.map((r) => r.id) : [])}
                    />
                  </th>
                  <th>成员</th><th>主机</th><th>服务器账号</th><th>说明</th><th>提交时间</th><th className="col-actions">操作</th>
                </tr>
              </thead>
              <tbody>
                {requests.map((request) => (
                  <tr key={request.id}>
                    <td>
                      <input
                        type="checkbox"
                        aria-label={`选择申请 ${request.host_name}/${request.username}`}
                        checked={selectedRequests.includes(request.id)}
                        onChange={(e) => setSelectedRequests((prev) =>
                          e.target.checked ? [...prev, request.id] : prev.filter((id) => id !== request.id),
                        )}
                      />
                    </td>
                    <td>{request.display_name ?? request.member_id}</td>
                    <td>{request.host_name}</td>
                    <td>{request.username}</td>
                    <td>{request.note ?? '—'}</td>
                    <td>{formatTime(request.created_at)}</td>
                    <td className="cell-actions">
                      <button type="button" className="btn-link" disabled={batchBusy} onClick={() => void decideRequest(request.id, 'approve')}>批准</button>
                      <button type="button" className="btn-link btn-link-danger" disabled={batchBusy} onClick={() => void decideRequest(request.id, 'reject')}>驳回</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}
      <div className="filter-bar">
        <div className="tabs" role="tablist" aria-label="按匹配状态筛选">
          {LINK_STATUS_TABS.map((item) => (
            <button key={item.id} type="button" role="tab" aria-selected={status === item.id}
              className={`tab ${status === item.id ? 'is-active' : ''}`} onClick={() => setStatus(item.id)}>
              {item.label} {counts ? <span className="tab-count">{countOf(item.id)}</span> : null}
            </button>
          ))}
        </div>
        <input className="text-input" type="search" placeholder="搜索主机、账号或成员"
          aria-label="搜索匹配记录" value={query} onChange={(e) => setQuery(e.target.value)} />
      </div>
      {rows === null ? <Loading text="正在读取匹配结果…" /> : (
        <>
          <div className="table-scroll">
            <table className="data-table">
              <thead><tr><th>主机</th><th>账号</th><th>成员</th><th>状态</th><th className="col-actions">操作</th></tr></thead>
              <tbody>
                {visible.length === 0 ? <EmptyRow colSpan={5} text="没有符合条件的匹配记录" /> : visible.map((row) => (
                  <tr key={row.id}>
                    <td>{row.host_name}</td>
                    <td>
                      {row.username}
                      {row.last_seen_at ? <span className="cell-note">最后出现 {formatTime(row.last_seen_at)}</span> : null}
                    </td>
                    <td>{row.display_name ?? row.member_id ?? '—'}</td>
                    <td>
                      <Pill text={linkStatusLabel(row.status)} tone={linkStatusTone(row.status)} />
                      {row.source && row.status !== 'unmatched' ? <span className="cell-note">{row.source}</span> : null}
                    </td>
                    <td className="cell-actions">
                      <button className="btn-link" onClick={() => { setTarget(row); setMemberId(''); setBindError(''); }}>绑定成员</button>
                      {row.status === 'unmatched' || row.status === 'conflict' ? (
                        <button type="button" className="btn-link" onClick={() => openProvision(row)}>创建服务器账号</button>
                      ) : null}
                      {row.status !== 'ignored' ? <button type="button" className="btn-link" onClick={() => void act('/api/access/links/ignore', row, '已忽略')}>忽略</button> : null}
                      {row.status !== 'unmatched' ? <button type="button" className="btn-link" onClick={() => void act('/api/access/links/unlink', row, '已解除')}>解除</button> : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {pages > 1 ? <div className="pager">
            <button className="btn-secondary" disabled={current === 0} onClick={() => setPage(current - 1)}>上一页</button>
            <span className="pager-note">{current + 1} / {pages} 页 · 共 {filtered.length} 条</span>
            <button className="btn-secondary" disabled={current + 1 === pages} onClick={() => setPage(current + 1)}>下一页</button>
          </div> : null}
        </>
      )}
      {target && <div className="modal-backdrop" role="dialog"><div className="modal">
        <div className="modal-head"><h2>绑定成员 · {target.host_name} / {target.username}</h2></div>
        <p className="muted">绑定将替换当前关联（{target.display_name || target.member_id || '无'}），并影响成员可见的主机和账号数据。</p>
        <label className="field">成员<select value={memberId} onChange={e => setMemberId(e.target.value)}>
          <option value="">请选择启用的成员</option>
          {members.map(row => <option key={row.id} value={row.id}>{memberLabel(row)}</option>)}
        </select></label>
        {bindError && <ErrorBanner message={bindError} />}
        <div className="modal-actions">
          <button className="btn-secondary" disabled={busy} onClick={() => setTarget(null)}>取消</button>
          <button className="btn-primary" disabled={!memberId || busy} onClick={() => void bind()}>确认绑定</button>
        </div>
      </div></div>}
      {provision ? (
        fleet ? <AccountAdminDialog
          hosts={fleet.hosts ?? []}
          writeEnabled={fleet.write_enabled === true}
          initialHost={provision.host}
          initialAccount={provision.account}
          initialOperation="create"
          onClose={() => setProvision(null)}
          onDone={(message) => {
            props.onNotice(message + ' · 账号创建后，下一次主机扫描会自动完成匹配');
            setProvision(null);
            load();
          }}
        /> : <div className="modal-backdrop" role="dialog"><div className="modal">
          <div className="modal-head"><h2>创建服务器账号 · {provision.host} / {provision.account}</h2></div>
          <Loading text="正在读取主机清单…" />
          <div className="modal-actions"><button className="btn-secondary" onClick={() => setProvision(null)}>取消</button></div>
        </div></div>
      ) : null}
    </Card>
  );
}

type LinkStatusFilter = 'attention' | 'unmatched' | 'conflict' | 'auto' | 'confirmed' | 'ignored' | 'all';
interface LinkCounts { total?: number; auto?: number; conflict?: number; unmatched?: number; confirmed?: number; ignored?: number; }
const LINK_PAGE_SIZE = 20;
const LINK_STATUS_TABS: Array<{ id: LinkStatusFilter; label: string }> = [
  { id: 'attention', label: '待处理' },
  { id: 'unmatched', label: '未匹配' },
  { id: 'conflict', label: '冲突' },
  { id: 'auto', label: '自动匹配' },
  { id: 'confirmed', label: '已确认' },
  { id: 'ignored', label: '已忽略' },
  { id: 'all', label: '全部' },
];

const filters = {
  all: '全部', expired: '已到期', expiring: '即将到期', disabled: '已停用', orphaned: '孤立账号', stale: '长期未出现', dormant: '休眠',
};
type LifecycleData = { accounts: LifecycleRow[]; summary: Record<string, number> };

function LifecycleTab(props: { onError: (v: string | null) => void; onNotice: (v: string | null) => void }): React.JSX.Element {
  const [status, setStatus] = useState('all');
  const [refresh, setRefresh] = useState(0);
  const [data, setData] = useState<LifecycleData | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let current = true;
    setData(null);
    props.onError(null);
    fetchJson<LifecycleData>('/api/access/lifecycle?status=' + status)
      .then(payload => { if (current) setData(payload); })
      .catch(e => { if (current) props.onError(e.message); });
    return () => { current = false; };
  }, [status, refresh]);

  async function apply(row?: LifecycleRow): Promise<void> {
    const label = row?.disabled_at ? '恢复关联' : '停用关联';
    const target = row ? row.host_name + ' / ' + row.username : '';
    if (!(await confirmAction({
      title: row ? `确认${label}` : '批量处理到期账号',
      message: row ? `${target} · 确认${label}？仅更改平台关联，不修改主机登录权限。`
        : '处理全部已到期账号？此操作不受当前筛选限制。所有到期的平台账号将停用，已到期的服务器账号关联将被忽略。主机上的账号和文件会保留。',
      confirmLabel: row ? label : '确认处理',
      danger: true,
    }))) return;
    setBusy(true);
    props.onNotice(null);
    try {
      if (row) {
        await postJson('/api/access/links/' + (row.disabled_at ? 'enable' : 'disable'), { host_name: row.host_name, username: row.username });
        props.onNotice('已' + label + ' · ' + target);
      } else {
        const result = await postJson<{ platform: number; accounts: number }>('/api/access/lifecycle/expire');
        props.onNotice('已停用 ' + result.platform + ' 个平台账号，忽略 ' + result.accounts + ' 条服务器账号关联。');
      }
      setRefresh(n => n + 1);
    } catch (error) { props.onError((error as Error).message); } finally { setBusy(false); }
  }

  const summary = data?.summary;
  return <Card title="账号生命周期" hint="关联状态只影响平台内的匹配与可见范围"
    action={<div className="page-actions">
      <select className="text-input" value={status} disabled={busy} onChange={e => setStatus(e.target.value)}>
        {Object.entries(filters).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select>
      <button className="btn-secondary" disabled={busy} onClick={() => setRefresh(n => n + 1)}>刷新</button>
      <button className="btn-secondary" disabled={busy || !data} onClick={() => void apply()}>处理全部到期账号</button>
    </div>}>
    {summary && <p className="muted admin-inset">全局统计 · 平台账号已到期 {summary.platform_expired}，即将到期 {summary.platform_expiring} · 服务器账号已到期 {summary.account_expired}，即将到期 {summary.account_expiring}，已停用 {summary.account_disabled}，孤立 {summary.orphaned}，长期未出现 {summary.stale}，休眠 {summary.dormant}</p>}
    {data && <div className="table-scroll"><table className="data-table">
      <thead><tr><th>主机</th><th>账号</th><th>成员</th><th>关联状态</th><th>到期</th><th>最后出现</th><th>停用时间</th><th className="col-actions">操作</th></tr></thead>
      <tbody>{!data.accounts.length ? <EmptyRow colSpan={8} text="没有符合条件的账号" /> : data.accounts.map(row =>
        <tr key={row.host_name + '/' + row.username}>
          <td>{row.host_name}</td><td>{row.username}</td><td>{row.display_name ?? '—'}</td>
          <td>{row.disabled_at ? '已停用' : linkStatusLabel(row.status)}</td><td>{row.expires_at ?? '—'}</td>
          <td>{row.last_seen_at ?? '—'}</td><td>{row.disabled_at ?? '—'}</td>
          <td className="cell-actions"><button className="btn-link" disabled={busy} onClick={() => void apply(row)}>{row.disabled_at ? '恢复关联' : '停用关联'}</button></td>
        </tr>)}</tbody>
    </table></div>}
  </Card>;
}

function TokensTab(props: { onError: (v: string | null) => void; onNotice: (v: string | null) => void }): React.JSX.Element {
  const [rows, setRows] = useState<ApiTokenRow[] | null>(null);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [role, setRole] = useState('viewer');
  const [scope, setScope] = useState('self');
  const [member, setMember] = useState('');
  const [expires, setExpires] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { members } = useMembers(props.onError);
  const [created, setCreated] = useState<string | null>(null);
  const [serverUrl, setServerUrl] = useState('');

  const load = (): void => {
    fetchJson<{ tokens: ApiTokenRow[] }>('/api/access/tokens')
      .then((payload) => setRows(payload.tokens))
      .catch((cause: unknown) => props.onError(cause instanceof Error ? cause.message : '读取令牌失败'));
  };
  useEffect(() => {
    load();
    if (hasBridge()) {
      bridge().api.serverInfo()
        .then((info) => setServerUrl(info.url ?? ''))
        .catch(() => undefined);
    }
  }, []);

  async function create(): Promise<void> {
    props.onError(null);
    setBusy(true);
    setError('');
    try {
      const result = await postJson<{ token: string }>('/api/access/tokens', {
        name: name.trim(), role, scope, member_id: member ? Number(member) : null, expires_at: expires || null,
      });
      setCreated(result.token ?? null);
      props.onNotice('令牌已创建，仅显示这一次');
      setName(''); setOpen(false); load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '创建令牌失败');
    } finally { setBusy(false); }
  }

  async function revoke(row: ApiTokenRow): Promise<void> {
    if (!(await confirmAction({
      title: '吊销 API 令牌',
      message: `确定吊销令牌「${row.name}」？吊销后使用该令牌的脚本与 MCP Agent 将立即失效。`,
      confirmLabel: '吊销令牌',
      danger: true,
    }))) return;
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
      {created ? (
        <TokenRevealBanner token={created} onDismiss={() => setCreated(null)} standalone />
      ) : null}
      <Card title={`API 令牌 · ${rows.length} 个`} hint="可用于 REST 只读接口及 /mcp（MCP 工具按令牌角色开放读写与管理能力）"
        action={<button type="button" className="btn-primary" onClick={() => {
          setError(''); setMember(''); setName(''); setRole('viewer'); setScope('self'); setExpires(''); setOpen(true);
        }}>新建令牌</button>}>
        <div className="table-scroll">
          <table className="data-table">
            <thead><tr><th>名称</th><th>角色</th><th>范围</th><th>成员</th><th>到期</th><th>最后使用</th><th className="col-actions">操作</th></tr></thead>
            <tbody>
              {rows.length === 0 ? <EmptyRow colSpan={7} text="还没有 API 令牌" /> : rows.map((row) => (
                <tr key={row.id}>
                  <td><strong>{row.name}</strong></td>
                  <td>{roleLabel(row.role)}</td>
                  <td>{row.scope === 'self' ? '本人主机' : '全部'}</td>
                  <td>{row.member_name ?? row.member_id ?? '—'}</td>
                  <td className="cell-muted">{row.expires_at ? row.expires_at.slice(0, 10) : '长期'}</td>
                  <td className="cell-muted">{row.last_used_at ? formatTime(row.last_used_at) : '未使用'}</td>
                  <td className="cell-actions"><button type="button" className="btn-link btn-link-danger" onClick={() => void revoke(row)}>吊销</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
      <Card title="MCP 接入说明" hint="Streamable HTTP 端点，支持 Claude Code、Cursor 等 Agent 客户端">
        <McpSetupGuide serverUrl={serverUrl} token={created} mode="admin" />
      </Card>
      {open ? (
        <div className="modal-backdrop" role="dialog">
          <div className="modal">
            <div className="modal-head"><h2>新建 API 令牌</h2><button type="button" className="btn-link" disabled={busy} onClick={() => setOpen(false)}>关闭</button></div>
            <div className="form-grid">
              <label className="field"><span>名称</span><input className="text-input" value={name} onChange={(e) => setName(e.target.value)} /></label>
              <label className="field"><span>角色</span>
                <select className="text-input" value={role} onChange={e => { setRole(e.target.value); setScope(e.target.value === 'viewer' ? 'self' : 'all'); }}>
                  <option value="viewer">成员（viewer）</option><option value="operator">运维（operator）</option><option value="admin">管理员（admin）</option>
                </select></label>
              <label className="field">可见范围<select value={scope} disabled={role === 'viewer'} onChange={e => setScope(e.target.value)}>
                <option value="self">本人主机</option><option value="all">全部主机</option>
              </select></label>
              <label className="field">到期日（可选）<input className="text-input" type="date" value={expires} onChange={e => setExpires(e.target.value)} /></label>
              <label className="field"><span>{scope === 'self' ? '关联成员' : '关联成员（可选，用于 MCP 个人容器/预约工具）'}</span>
                <select value={member} onChange={e => setMember(e.target.value)}>
                  <option value="">{scope === 'self' ? '请选择成员' : '不绑定成员'}</option>
                  {members.filter(m => m.status === 'active').map(m => <option key={m.id} value={m.id}>{memberLabel(m)}</option>)}
                </select></label>
            </div>
            {error && <ErrorBanner message={error} />}
            <div className="modal-actions">
              <button type="button" className="btn-secondary" disabled={busy} onClick={() => setOpen(false)}>取消</button>
              <button type="button" className="btn-primary" disabled={busy || !name.trim() || (scope === 'self' && !member)} onClick={() => void create()}>创建</button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
