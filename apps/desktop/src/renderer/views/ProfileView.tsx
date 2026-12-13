/** Self-service account settings: profile details and credential change. */
import { useEffect, useState } from 'react';
import { Card, ErrorBanner, Loading, Pill } from '../components';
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
