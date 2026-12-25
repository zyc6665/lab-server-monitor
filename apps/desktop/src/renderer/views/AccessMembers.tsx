import { useEffect, useMemo, useState } from 'react';
import type { AccessHostOption, AccessOptionsResponse, MemberRow } from '../api-types';
import { fetchJson, postJson, sendJson } from '../bridge';
import { confirmAction } from '../confirm';
import { Card, EmptyRow, ErrorBanner, Loading, Pill } from '../components';
import {
  CredentialBanner,
  PasswordInput,
  validatePlatformPassword,
  type OnboardingCredential,
} from '../password-utils';
import { MemberProvisionDialog } from './MemberProvisionDialog';

export const identities: Record<string, string> = { student: '学生', teacher: '教师', external: '外部人员', other: '其他' };
const aliasTypes: Record<string, string> = { username: '用户名', email: '邮箱', student_id: '学号', other: '其他' };
const fields = { display_name: '姓名', email: '邮箱', research_group: '课题组', student_id: '学号', cohort: '年级', note: '备注' };
type Profile = Pick<MemberRow, keyof typeof fields | 'identity'>;
type Alias = { id: number; kind: string; value: string };

export function memberLabel(row: MemberRow): string {
  const login = row.login_username || row.usernames?.[0] || row.student_id;
  return [row.display_name, login, row.research_group, '#' + row.id].filter(Boolean).join(' · ');
}

export function profilePayload(profile: Profile): Profile {
  return {
    display_name: profile.display_name.trim(), identity: profile.identity || null,
    email: profile.email?.trim() || null, research_group: profile.research_group?.trim() || null,
    student_id: profile.student_id?.trim() || null, cohort: profile.cohort?.trim() || null,
    note: profile.note?.trim() || null,
  };
}

function splitUsernames(value: string): string[] {
  return Array.from(new Set(value.split(/[,，;；、\s]+/).map((item) => item.trim()).filter(Boolean)));
}

export function MembersTab({
  onNotice,
  currentUsername,
}: {
  onNotice: (value: string) => void;
  currentUsername?: string | null;
}): React.JSX.Element {
  const [rows, setRows] = useState<MemberRow[] | null>(null);
  const [hosts, setHosts] = useState<AccessHostOption[]>([]);
  const [writeEnabled, setWriteEnabled] = useState(false);
  const [editor, setEditor] = useState<MemberRow | 'new' | null>(null);
  const [aliases, setAliases] = useState<MemberRow | null>(null);
  const [provisioning, setProvisioning] = useState<MemberRow | null>(null);
  const [actionTarget, setActionTarget] = useState<{ row: MemberRow; kind: 'disable' | 'restore' | 'delete' } | null>(null);
  const [restoreAccess, setRestoreAccess] = useState(true);
  const [deleteWebAction, setDeleteWebAction] = useState<'unlink' | 'disable' | 'delete'>('unlink');
  const [credential, setCredential] = useState<OnboardingCredential | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'disabled'>('all');
  const [identityFilter, setIdentityFilter] = useState('');
  const base = '/api/access/members';

  function load(): void {
    setError('');
    fetchJson<{ members: MemberRow[] }>(base)
      .then((data) => setRows(data.members))
      .catch((e) => setError(e.message));
    fetchJson<AccessOptionsResponse>('/api/access/options')
      .then((opts) => {
        setHosts(opts.hosts ?? []);
        setWriteEnabled(opts.write_enabled === true);
      })
      .catch(() => undefined);
  }
  useEffect(load, []);

  function openAction(row: MemberRow, kind: 'disable' | 'restore' | 'delete'): void {
    setRestoreAccess(true);
    setDeleteWebAction(row.login_username ? 'disable' : 'unlink');
    setActionTarget({ row, kind });
  }

  async function confirmMemberAction(): Promise<void> {
    if (!actionTarget) return;
    const { row, kind } = actionTarget;
    setBusy(true);
    setError('');
    try {
      if (kind === 'delete') {
        await sendJson('DELETE', `${base}/${row.id}`, { web_user_action: deleteWebAction });
        const suffix = row.login_username
          ? deleteWebAction === 'delete'
            ? `（已同时删除平台账号 ${row.login_username}）`
            : deleteWebAction === 'disable'
              ? `（已同时停用平台账号 ${row.login_username}）`
              : `（已解除平台账号 ${row.login_username} 绑定）`
          : '';
        onNotice(`已删除档案 ${row.display_name}${suffix}`);
      } else if (kind === 'disable') {
        await sendJson('PATCH', `${base}/${row.id}`, { status: 'disabled' });
        onNotice(`已停用成员 ${row.display_name}（已锁定平台登录、忽略主机关联并吊销相关 API 令牌）`);
      } else {
        await sendJson('PATCH', `${base}/${row.id}`, { status: 'active', restore_access: restoreAccess });
        onNotice(
          restoreAccess
            ? `已恢复成员 ${row.display_name} 及其平台登录与主机关联`
            : `已恢复成员档案 ${row.display_name}`,
        );
      }
      setActionTarget(null);
      load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const filtered = useMemo(() => {
    if (!rows) return null;
    const needle = query.trim().toLowerCase();
    return rows.filter((row) => {
      if (statusFilter === 'active' && row.status === 'disabled') return false;
      if (statusFilter === 'disabled' && row.status !== 'disabled') return false;
      if (identityFilter && (row.identity ?? '') !== identityFilter) return false;
      if (!needle) return true;
      return [
        memberLabel(row),
        row.email,
        row.cohort,
        row.student_id,
        identities[row.identity ?? ''],
        ...(row.usernames ?? []),
        ...(row.linked_hosts ?? []).map((h) => h.host_name),
      ].join(' ').toLowerCase().includes(needle);
    });
  }, [rows, query, statusFilter, identityFilter]);

  return <>
    {error && <ErrorBanner message={error} />}
    {credential ? <CredentialBanner credential={credential} onDismiss={() => setCredential(null)} /> : null}
    <Card
      title={`实验室成员 · ${filtered?.length ?? 0} 人`}
      action={
        <div className="page-actions">
          <select
            className="text-input"
            aria-label="按状态筛选成员"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as 'all' | 'active' | 'disabled')}
          >
            <option value="all">全部状态</option>
            <option value="active">正常</option>
            <option value="disabled">已停用</option>
          </select>
          <select
            className="text-input"
            aria-label="按身份筛选成员"
            value={identityFilter}
            onChange={(e) => setIdentityFilter(e.target.value)}
          >
            <option value="">全部身份</option>
            {Object.entries(identities).map(([id, label]) => (
              <option key={id} value={id}>{label}</option>
            ))}
          </select>
          <input
            className="text-input"
            type="search"
            placeholder="姓名、账号、主机、课题组…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <button type="button" className="btn-primary" onClick={() => setEditor('new')}>新增成员</button>
        </div>
      }
    >
      {!filtered ? error ? <button type="button" className="btn-secondary" onClick={load}>重试</button> : <Loading text="正在读取成员…" /> :
      <div className="table-scroll"><table className="data-table">
        <thead>
          <tr>
            <th>姓名</th>
            <th>登录账号</th>
            <th>服务器用户名</th>
            <th>课题组</th>
            <th>邮箱</th>
            <th>状态</th>
            <th className="col-actions">操作</th>
          </tr>
        </thead>
        <tbody>
          {!filtered.length ? <EmptyRow colSpan={7} text="没有符合条件的成员" /> : filtered.map((row) => {
            const isSelf = Boolean(currentUsername && row.login_username === currentUsername);
            const linked = row.linked_hosts ?? [];
            const hostSummary = linked.length > 0
              ? `${linked.length} 台主机：${linked.map((h) => h.host_name).join('、')}`
              : `${row.account_count ?? 0} 个主机账号已匹配`;
            return (
              <tr key={row.id}>
                <td>
                  <strong>{row.display_name}</strong>
                  <span className="cell-note">{[identities[row.identity ?? ''], row.cohort, row.student_id].filter(Boolean).join(' · ')}</span>
                </td>
                <td>{row.login_username || '—'}</td>
                <td title={hostSummary}>
                  {(row.usernames ?? []).join('、') || '—'}
                  <span className="cell-note">{hostSummary}</span>
                </td>
                <td>{row.research_group || '—'}</td>
                <td>{row.email || '—'}</td>
                <td>{row.status === 'disabled' ? <Pill text="已停用" tone="muted" /> : <Pill text="正常" tone="ok" />}</td>
                <td className="cell-actions">
                  {row.status !== 'disabled' ? (
                    <button type="button" className="btn-link" disabled={busy} onClick={() => setProvisioning(row)}>开通主机</button>
                  ) : null}
                  <button type="button" className="btn-link" disabled={busy} onClick={() => setEditor(row)}>编辑</button>
                  <button type="button" className="btn-link" disabled={busy} onClick={() => setAliases(row)}>别名</button>
                  <button
                    type="button"
                    className="btn-link"
                    disabled={busy || (row.status !== 'disabled' && isSelf)}
                    title={row.status !== 'disabled' && isSelf ? '不能停用与当前登录账号关联的成员' : undefined}
                    onClick={() => openAction(row, row.status === 'disabled' ? 'restore' : 'disable')}
                  >
                    {row.status === 'disabled' ? '恢复' : '停用'}
                  </button>
                  <button type="button" className="btn-link btn-link-danger" disabled={busy} onClick={() => openAction(row, 'delete')}>删除档案</button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table></div>}
    </Card>

    {editor ? (
      <ProfileDialog
        row={editor === 'new' ? null : editor}
        close={() => setEditor(null)}
        saved={(message, nextCred) => {
          setEditor(null);
          if (nextCred) setCredential(nextCred);
          onNotice(message);
          load();
        }}
      />
    ) : null}

    {aliases ? (
      <AliasesDialog member={aliases} close={() => { setAliases(null); load(); }} />
    ) : null}

    {provisioning ? (
      <MemberProvisionDialog
        member={provisioning}
        initialHosts={hosts}
        initialWriteEnabled={writeEnabled}
        onClose={() => setProvisioning(null)}
        onChanged={(message) => { onNotice(message); load(); }}
      />
    ) : null}

    {actionTarget ? (
      <div className="modal-backdrop" role="dialog" aria-label="成员状态操作">
        <div className="modal confirm-modal">
          <div className="modal-head">
            <h2>
              {actionTarget.kind === 'disable'
                ? `停用成员 · ${actionTarget.row.display_name}`
                : actionTarget.kind === 'restore'
                  ? `恢复成员 · ${actionTarget.row.display_name}`
                  : `删除成员档案 · ${actionTarget.row.display_name}`}
            </h2>
            <button type="button" className="btn-link" disabled={busy} onClick={() => setActionTarget(null)}>关闭</button>
          </div>

          <div className="impact-box">
            <strong>影响范围</strong>
            <ul>
              <li>平台登录：{actionTarget.row.login_username ? `已绑定「${actionTarget.row.login_username}」` : '未绑定'}</li>
              <li>
                主机账号关联：{actionTarget.row.account_count ?? 0} 条
                {(actionTarget.row.linked_hosts ?? []).length > 0
                  ? `（${(actionTarget.row.linked_hosts ?? []).map((h) => h.host_name).join('、')}）`
                  : ''}
              </li>
              <li>关联 API / MCP 令牌：{actionTarget.row.token_count ?? 0} 个</li>
            </ul>
          </div>

          {actionTarget.kind === 'disable' ? (
            <p className="muted small" style={{ margin: 0 }}>
              停用成员会立即停用其平台登录、终止在线会话、忽略主机账号关联并吊销相关 API / MCP 令牌。主机上的 Linux 账号与文件不会被删除；如需停用 Linux 登录，可前往「批量账号」或主机详情操作。
            </p>
          ) : null}

          {actionTarget.kind === 'restore' ? (
            <label className="check-inline">
              <input
                type="checkbox"
                checked={restoreAccess}
                onChange={(e) => setRestoreAccess(e.target.checked)}
              />
              同时恢复平台登录及此前因停用成员而忽略的主机关联
            </label>
          ) : null}

          {actionTarget.kind === 'delete' ? (
            actionTarget.row.login_username ? (
              <div className="radio-stack">
                <span className="muted small">关联的平台账号「{actionTarget.row.login_username}」处理方式：</span>
                <label className="radio-option">
                  <input
                    type="radio"
                    name="deleteWebAction"
                    checked={deleteWebAction === 'disable'}
                    disabled={Boolean(currentUsername && actionTarget.row.login_username === currentUsername)}
                    onChange={() => setDeleteWebAction('disable')}
                  />
                  <span>同时停用平台账号（推荐，保留账号记录但禁止登录）</span>
                </label>
                <label className="radio-option">
                  <input
                    type="radio"
                    name="deleteWebAction"
                    checked={deleteWebAction === 'delete'}
                    disabled={Boolean(currentUsername && actionTarget.row.login_username === currentUsername)}
                    onChange={() => setDeleteWebAction('delete')}
                  />
                  <span>同时彻底删除平台账号「{actionTarget.row.login_username}」</span>
                </label>
                <label className="radio-option">
                  <input
                    type="radio"
                    name="deleteWebAction"
                    checked={deleteWebAction === 'unlink'}
                    onChange={() => setDeleteWebAction('unlink')}
                  />
                  <span>仅解除绑定，保留平台账号</span>
                </label>
              </div>
            ) : (
              <p className="muted small" style={{ margin: 0 }}>
                将删除成员档案、所有别名及关联 API 令牌，并解除主机账号关联（不会删除服务器上的 Linux 账号）。
              </p>
            )
          ) : null}

          <div className="modal-actions">
            <button type="button" className="btn-secondary" disabled={busy} onClick={() => setActionTarget(null)}>取消</button>
            <button
              type="button"
              className={actionTarget.kind === 'restore' ? 'btn-primary' : 'btn-danger'}
              disabled={busy}
              onClick={() => void confirmMemberAction()}
            >
              {actionTarget.kind === 'disable' ? '确认停用' : actionTarget.kind === 'restore' ? '确认恢复' : '确认删除'}
            </button>
          </div>
        </div>
      </div>
    ) : null}
  </>;
}

function ProfileDialog({ row, close, saved }: {
  row: MemberRow | null;
  close: () => void;
  saved: (message: string, credential?: OnboardingCredential) => void;
}): React.JSX.Element {
  const [draft, setDraft] = useState<Profile>(row ?? {
    display_name: '', email: '', research_group: '', identity: '', student_id: '', cohort: '', note: '',
  });
  const [servers, setServers] = useState((row?.usernames ?? []).join('、'));
  const [createLogin, setCreateLogin] = useState(false);
  const [loginName, setLoginName] = useState('');
  const [loginSecret, setLoginSecret] = useState('');
  const [loginRole, setLoginRole] = useState<'viewer' | 'operator' | 'admin'>('viewer');
  const [loginScope, setLoginScope] = useState<'self' | 'all'>('self');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const pwdIssue = !row && createLogin && loginSecret ? validatePlatformPassword(loginSecret) : null;
  const canSave = !busy
    && Boolean(draft.display_name.trim())
    && (!createLogin || Boolean(row) || (Boolean(loginName.trim()) && Boolean(loginSecret) && pwdIssue === null));

  async function save(): Promise<void> {
    setBusy(true);
    setError('');
    try {
      const body = profilePayload(draft);
      const serverList = splitUsernames(servers);
      let conflicts: string[] = [];
      let cred: OnboardingCredential | undefined;
      if (row) {
        const res = await sendJson<{ conflicts?: string[] }>('PATCH', '/api/access/members/' + row.id, {
          ...body,
          server_usernames: serverList,
        });
        conflicts = res?.conflicts ?? [];
      } else {
        const payload: Record<string, unknown> = {
          ...body,
          server_usernames: serverList,
        };
        if (createLogin) {
          payload.create_login = {
            username: loginName.trim(),
            password: loginSecret,
            role: loginRole,
            scope: loginRole === 'viewer' ? 'self' : loginScope,
          };
        }
        const res = await postJson<{ conflicts?: string[] }>('/api/access/members', payload);
        conflicts = res?.conflicts ?? [];
        if (createLogin) {
          cred = {
            title: `已新增成员并开通平台账号「${loginName.trim()}」`,
            displayName: body.display_name,
            loginUsername: loginName.trim(),
            platformPassword: loginSecret,
          };
        }
      }
      const warn = conflicts.length > 0 ? `；以下服务器用户名已被其他成员占用，未写入：${conflicts.join('、')}` : '';
      saved(`已保存成员 ${body.display_name}${warn}`, cred);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const field = (key: keyof typeof fields): React.JSX.Element => (
    <label className="field" key={key}>
      <span>{fields[key]}</span>
      <input
        className="text-input"
        value={draft[key] ?? ''}
        onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
      />
    </label>
  );

  return (
    <div className="modal-backdrop" role="dialog" aria-label="成员档案">
      <div className="modal modal-wide">
        <div className="modal-head">
          <h2>{row ? '编辑成员 · ' + row.display_name : '新增成员'}</h2>
          <button type="button" className="btn-link" disabled={busy} onClick={close}>关闭</button>
        </div>
        <div className="form-grid">{field('display_name')}{field('email')}{field('research_group')}</div>
        <label className="field">
          <span>服务器用户名（可选）</span>
          <input
            className="text-input"
            placeholder="如 zhangs、lisi；多个用顿号或逗号分隔"
            value={servers}
            onChange={(e) => setServers(e.target.value)}
          />
          <span className="cell-note">用于匹配各主机上的 Linux 账号，保存后会自动更新账号匹配。</span>
        </label>
        <details className="form-advanced" open={!!row}>
          <summary>身份、学号与备注</summary>
          <div className="form-grid">
            <label className="field">
              <span>身份</span>
              <select className="text-input" value={draft.identity ?? ''} onChange={(e) => setDraft({ ...draft, identity: e.target.value })}>
                <option value="">未指定</option>
                {Object.entries(identities).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
              </select>
            </label>
            {field('student_id')}{field('cohort')}{field('note')}
          </div>
        </details>

        {!row ? (
          <div className="provision-section">
            <label className="check-inline">
              <input
                type="checkbox"
                checked={createLogin}
                onChange={(e) => setCreateLogin(e.target.checked)}
              />
              <strong>同时开通平台登录账号</strong>
            </label>
            {createLogin ? (
              <div className="form-grid">
                <label className="field">
                  <span>平台登录名</span>
                  <input
                    className="text-input"
                    placeholder="如 zhangsan"
                    value={loginName}
                    onChange={(e) => setLoginName(e.target.value)}
                  />
                </label>
                <label className="field">
                  <span>初始密码（首次登录需修改）</span>
                  <PasswordInput value={loginSecret} onChange={setLoginSecret} mode="platform" disabled={busy} />
                </label>
                <label className="field">
                  <span>角色</span>
                  <select
                    className="text-input"
                    value={loginRole}
                    onChange={(e) => {
                      const next = e.target.value as 'viewer' | 'operator' | 'admin';
                      setLoginRole(next);
                      setLoginScope(next === 'viewer' ? 'self' : 'all');
                    }}
                  >
                    <option value="viewer">成员</option>
                    <option value="operator">运维</option>
                    <option value="admin">管理员</option>
                  </select>
                </label>
                <label className="field">
                  <span>可见范围</span>
                  <select
                    className="text-input"
                    value={loginScope}
                    disabled={loginRole === 'viewer'}
                    onChange={(e) => setLoginScope(e.target.value as 'self' | 'all')}
                  >
                    <option value="self">本人主机</option>
                    <option value="all">全部主机</option>
                  </select>
                </label>
              </div>
            ) : null}
          </div>
        ) : null}

        {error && <ErrorBanner message={error} />}
        <div className="modal-actions">
          <button type="button" className="btn-secondary" disabled={busy} onClick={close}>取消</button>
          <button type="button" className="btn-primary" disabled={!canSave} onClick={() => void save()}>保存</button>
        </div>
      </div>
    </div>
  );
}

function AliasesDialog({ member, close }: { member: MemberRow; close: () => void }): React.JSX.Element {
  const [rows, setRows] = useState<Alias[]>([]);
  const [kind, setKind] = useState('username');
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);
  const path = '/api/access/members/' + member.id + '/aliases';
  useEffect(() => {
    fetchJson<{ aliases: Alias[] }>(path).then((data) => setRows(data.aliases))
      .catch((e) => setError(e.message)).finally(() => setBusy(false));
  }, [path]);
  async function change(row?: Alias): Promise<void> {
    if (row && !(await confirmAction({
      title: '移除成员别名',
      message: `确定移除别名「${row.value}」？`,
      confirmLabel: '移除',
      danger: true,
    }))) return;
    setBusy(true);
    setError('');
    try {
      if (row) {
        await sendJson('DELETE', path + '/' + row.id);
        setRows(rows.filter((item) => item.id !== row.id));
      } else {
        const result = await postJson<{ alias: Alias }>(path, { kind, value: value.trim() });
        setRows([...rows, result.alias]);
        setValue('');
      }
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  return <div className="modal-backdrop" role="dialog" aria-label="成员别名"><div className="modal">
    <div className="modal-head"><h2>别名 · {memberLabel(member)}</h2><button type="button" className="btn-link" onClick={close}>关闭</button></div>
    <p className="muted">用户名别名可用于批量开通账号；变更后会自动重新匹配。</p>
    {rows.map((row) => <div className="step-head" key={row.id}>
      <span>{aliasTypes[row.kind] || row.kind} · {row.value}</span>
      <button type="button" className="btn-link btn-link-danger" disabled={busy} onClick={() => void change(row)}>移除</button>
    </div>)}
    <div className="form-grid">
      <label className="field"><span>类型</span><select className="text-input" value={kind} onChange={(e) => setKind(e.target.value)}>
        {Object.entries(aliasTypes).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select></label>
      <label className="field"><span>别名</span><input className="text-input" maxLength={256} value={value} onChange={(e) => setValue(e.target.value)} /></label>
    </div>
    {error && <ErrorBanner message={error} />}
    <div className="modal-actions"><button type="button" className="btn-primary" disabled={busy || !value.trim()} onClick={() => void change()}>添加别名</button></div>
  </div></div>;
}
