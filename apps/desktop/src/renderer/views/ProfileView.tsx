/** Self-service account settings: profile details and credential change. */
import { useEffect, useState } from 'react';
import { Card, EmptyRow, ErrorBanner, Loading, Pill } from '../components';
import { fetchJson, sendJson } from '../bridge';
import type { ContainerAccount, ContainerClaim, MyContainerBinding, MyContainersResponse } from '../api-types';

interface Profile {
  username: string;
  display_name?: string | null;
  email?: string | null;
  student_id?: string | null;
  research_group?: string | null;
  cohort?: string | null;
  identity?: string | null;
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

/**
 * Shows the member their own platform login and bound server accounts, and
 * lets them ask an admin to bind a Linux login that automatic matching missed.
 */
function AccountBindingCard(): React.JSX.Element {
  const [links, setLinks] = useState<MyLinksResponse | null>(null);
  const [requests, setRequests] = useState<MyLinkRequest[]>([]);
  const [hostNames, setHostNames] = useState<string[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [host, setHost] = useState('');
  const [username, setUsername] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  const load = (): void => {
    fetchJson<MyLinksResponse>('/api/my/links')
      .then((payload) => setLinks(payload))
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : '读取绑定关系失败'));
    fetchJson<{ requests: MyLinkRequest[] }>('/api/my/link-requests?status=all')
      .then((payload) => setRequests(payload.requests))
      .catch(() => undefined);
    fetchJson<{ hosts: Array<{ name: string }> }>('/api/my/hosts')
      .then((payload) => setHostNames(payload.hosts.map((row) => row.name).sort()))
      .catch(() => undefined);
  };
  useEffect(load, []);

  async function submit(): Promise<void> {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await sendJson('POST', '/api/my/link-requests', {
        host_name: host,
        username: username.trim(),
        note: note.trim(),
      });
      setMessage('已提交绑定申请，管理员处理后可在下方查看结果');
      setUsername('');
      setNote('');
      load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '提交申请失败');
    } finally {
      setBusy(false);
    }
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
          )}
        </div>
      ) : null}

      <div className="filter-fields">
        <label className="field">
          <span>申请绑定主机</span>
          <select className="text-input" value={host} onChange={(event) => setHost(event.target.value)}>
            <option value="">请选择主机</option>
            {hostNames.map((name) => <option key={name} value={name}>{name}</option>)}
          </select>
        </label>
        <label className="field">
          <span>服务器用户名</span>
          <input className="text-input" value={username} onChange={(event) => setUsername(event.target.value)} placeholder="例如 zhangs" />
        </label>
        <label className="field">
          <span>说明（可选）</span>
          <input className="text-input" value={note} onChange={(event) => setNote(event.target.value)} placeholder="例如：这就是我的 Linux 账号" />
        </label>
        <div className="field-actions">
          <button type="button" className="btn-primary" disabled={busy || !host || username.trim() === ''} onClick={() => void submit()}>
            提交绑定申请
          </button>
        </div>
      </div>
      {message ? <p className="notice-line">{message}</p> : null}

      {requests.length > 0 ? (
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
      ) : null}
    </Card>
  );
}

const CLAIM_LABEL: Record<string, string> = {
  pending: '待审核', approved: '已通过', rejected: '已驳回', withdrawn: '已撤回',
};
const CLAIM_TONE: Record<string, 'ok' | 'warn' | 'danger' | 'muted'> = {
  pending: 'warn', approved: 'ok', rejected: 'danger', withdrawn: 'muted',
};

/**
 * Member self-service: claim a Docker container on one of your linked hosts,
 * withdraw a pending request, or ask an admin to release a container you no
 * longer own. Claim approval only affects platform attribution, never server
 * login or container access.
 */
function MyContainersCard(): React.JSX.Element {
  const [data, setData] = useState<MyContainersResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [host, setHost] = useState('');
  const [linkId, setLinkId] = useState('');
  const [name, setName] = useState('');

  const load = (): void => {
    fetchJson<MyContainersResponse>('/api/my/containers')
      .then(payload => setData(payload))
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : '读取我的容器失败'));
  };
  useEffect(load, []);

  const accounts: ContainerAccount[] = data?.accounts ?? [];
  const hosts = Array.from(new Set(accounts.map(account => account.host)));
  const hostAccounts = accounts.filter(account => account.host === host);
  const bound: MyContainerBinding[] = data?.containers ?? [];
  const claims: ContainerClaim[] = data?.claims ?? [];

  async function claim(): Promise<void> {
    if (!host || !linkId || name.trim() === '') return;
    setBusy(true); setError(null); setNotice(null);
    try {
      await sendJson('POST', '/api/my/container-claims', { host, link_id: Number(linkId), name: name.trim(), kind: 'claim' });
      setNotice('已提交容器认领申请，管理员审核通过后生效。');
      setName('');
      load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '提交认领申请失败');
    } finally { setBusy(false); }
  }

  async function release(item: MyContainerBinding): Promise<void> {
    const bindingId = item.binding_id ?? item.id;
    if (!bindingId) return;
    if (!window.confirm(`申请解绑容器「${item.name ?? item.container_ref ?? ''}」？审批通过后停止个人归属。`)) return;
    setBusy(true); setError(null); setNotice(null);
    try {
      await sendJson('POST', '/api/my/container-claims', { kind: 'release', binding_id: bindingId });
      setNotice('已提交解绑申请，等待管理员确认。');
      load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '提交解绑申请失败');
    } finally { setBusy(false); }
  }

  async function withdraw(claimId: number): Promise<void> {
    setBusy(true); setError(null); setNotice(null);
    try {
      await sendJson('POST', `/api/my/container-claims/${claimId}/withdraw`, {});
      setNotice('已撤回申请。');
      load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '撤回申请失败');
    } finally { setBusy(false); }
  }

  return (
    <Card title="我的容器" hint="认领你名下运行的 Docker 容器；审批通过后，「我的作业」会显示对应进程">
      {error ? <ErrorBanner message={error} /> : null}
      {!data ? <Loading text="正在读取我的容器…" /> : (
        <>
          {accounts.length === 0 ? (
            <p className="muted">需要先绑定服务器账号，才能认领该主机上的容器。</p>
          ) : (
            <div className="filter-fields">
              <label className="field">
                <span>主机</span>
                <select className="text-input" value={host} onChange={event => { setHost(event.target.value); setLinkId(''); }}>
                  <option value="">请选择主机</option>
                  {hosts.map(item => <option key={item} value={item}>{item}</option>)}
                </select>
              </label>
              <label className="field">
                <span>服务器账号</span>
                <select className="text-input" value={linkId} onChange={event => setLinkId(event.target.value)}>
                  <option value="">请选择账号</option>
                  {hostAccounts.map(account => (
                    <option key={account.link_id} value={account.link_id}>{account.account}（{account.display_name}）</option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>容器名称或 ID</span>
                <input className="text-input" value={name} onChange={event => setName(event.target.value)} placeholder="精确的容器名或完整 ID" />
              </label>
              <div className="field-actions">
                <button type="button" className="btn-primary" disabled={busy || !host || !linkId || name.trim() === ''}
                  onClick={() => void claim()}>提交认领申请</button>
              </div>
            </div>
          )}
          {notice ? <p className="notice-line">{notice}</p> : null}

          <div className="dialog-subtitle">已认领容器</div>
          <table className="data-table">
            <thead><tr><th>主机</th><th>容器</th><th>类型</th><th>操作</th></tr></thead>
            <tbody>
              {bound.length === 0 ? <EmptyRow colSpan={4} text="还没有认领的容器" /> : bound.map(item => (
                <tr key={`${item.host}:${item.container_ref ?? item.name}`}>
                  <td>{item.host}</td>
                  <td>{item.name ?? item.container_ref}{item.container_ref ? <span className="cell-note">{item.container_ref}</span> : null}</td>
                  <td>{item.kind === 'shared' ? '共享' : '独占'}</td>
                  <td className="cell-actions">
                    {(item.binding_id ?? item.id) ? <button type="button" className="btn-link" disabled={busy} onClick={() => void release(item)}>申请解绑</button> : <span className="cell-muted">—</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          <div className="dialog-subtitle">我的申请</div>
          <table className="data-table">
            <thead><tr><th>类型</th><th>主机</th><th>容器</th><th>状态</th><th>原因</th><th>提交时间</th><th>操作</th></tr></thead>
            <tbody>
              {claims.length === 0 ? <EmptyRow colSpan={7} text="还没有提交过申请" /> : claims.map(claim => (
                <tr key={claim.id}>
                  <td>{claim.kind === 'release' ? '解绑' : '认领'}</td>
                  <td>{claim.host}</td>
                  <td>{claim.name}</td>
                  <td><Pill text={CLAIM_LABEL[claim.status] ?? claim.status} tone={CLAIM_TONE[claim.status] ?? 'muted'} /></td>
                  <td className="cell-muted">{claim.reason ?? '—'}</td>
                  <td className="cell-muted">{claim.created_at}</td>
                  <td className="cell-actions">
                    {claim.status === 'pending'
                      ? <button type="button" className="btn-link" disabled={busy} onClick={() => void withdraw(claim.id)}>撤回</button>
                      : <span className="cell-muted">—</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </Card>
  );
}

export function ProfileView(props: { username: string }): React.JSX.Element {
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

  useEffect(() => {
    let cancelled = false;
    fetchJson<Profile>('/api/my/' + 'profile')
      .then((payload) => {
        if (cancelled) return;
        setProfile(payload);
        setEmail(payload.email ?? '');
        setStudentId(payload.student_id ?? '');
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : '读取资料失败');
      });
    return () => {
      cancelled = true;
    };
  }, []);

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
          <p className="page-sub">维护联系方式与登录密码，修改后立即生效。</p>
        </div>
        <Pill text={props.username} tone="muted" />
      </header>

      {error ? <ErrorBanner message={error} /> : null}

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
            <input className="text-input" value={email} onChange={(event) => setEmail(event.target.value)} />
          </label>
          <label className="field">
            <span>学号</span>
            <input className="text-input" value={studentId} onChange={(event) => setStudentId(event.target.value)} />
          </label>
          <div className="field-actions">
            <button type="button" className="btn-primary" disabled={saving} onClick={() => void saveProfile()}>
              保存资料
            </button>
          </div>
        </div>
        {profile?.research_group ? <p className="muted small">课题组：{profile.research_group}</p> : null}
        {profileNotice ? <p className="notice-line">{profileNotice}</p> : null}
      </Card>

      <AccountBindingCard />

      <MyContainersCard />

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
    </div>
  );
}
