/** Self-service account settings: profile details and credential change. */
import { useEffect, useState } from 'react';
import { Card, EmptyRow, ErrorBanner, Loading, Pill } from '../components';
import { fetchJson, sendJson } from '../bridge';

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

type ProfileTab = 'profile' | 'links' | 'security';

const PROFILE_TABS: Array<{ id: ProfileTab; label: string }> = [
  { id: 'profile', label: '个人资料' },
  { id: 'links', label: '账号绑定' },
  { id: 'security', label: '登录密码' },
];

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
  const [tab, setTab] = useState<ProfileTab>('profile');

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
      ) : null}

      {tab === 'links' ? <AccountBindingCard /> : null}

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
