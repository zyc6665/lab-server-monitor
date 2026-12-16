/**
 * Self-registration form shown from the login screen when the administrator has
 * enabled invite-code registration. Uses the public `/api/registration`
 * endpoint (via the preload bridge); on success it returns to the member login.
 */
import { useState, type FormEvent } from 'react';
import { ArrowLeft, ArrowRight, KeyRound, Mail, UserRound } from 'lucide-react';
import { bridge } from '../bridge';

export function RegisterView(props: {
  serverUrl: string;
  onBack(): void;
  onRegistered(username: string): void;
}): React.JSX.Element {
  const [code, setCode] = useState('');
  const [username, setUsername] = useState('');
  const [secret, setSecret] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [studentId, setStudentId] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (busy || !code.trim() || !username.trim() || !secret) return;
    setError('');
    setBusy(true);
    try {
      if (!await bridge().api.probe()) throw new Error('连接未建立，请检查网络、服务器地址和证书。');
      const result = await bridge().api.register({
        code: code.trim(),
        username: username.trim(),
        password: secret,
        displayName: displayName.trim() || username.trim(),
        email: email.trim() || undefined,
        studentId: studentId.trim() || undefined,
      });
      if (!result.ok) throw new Error(result.error || '注册失败，请重试。');
      props.onRegistered(username.trim());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '注册失败，请重试。');
    } finally {
      setBusy(false);
    }
  }

  return <form onSubmit={submit} className="ll-form">
    <div className="ll-line">
      <button type="button" className="ll-quiet" onClick={props.onBack}><ArrowLeft size={16} />返回登录</button>
    </div>
    <div className="ll-title"><h2>注册新账号</h2></div>
    <p className="ll-prompt">使用管理员提供的邀请码创建账号，注册后只能查看本人关联的服务器。</p>
    <label>邀请码<span className="ll-field"><KeyRound size={17} />
      <input value={code} autoFocus onChange={e => setCode(e.target.value)} required maxLength={128} placeholder="请输入邀请码" /></span></label>
    <label>账号<span className="ll-field"><UserRound size={17} />
      <input value={username} autoComplete="username" onChange={e => setUsername(e.target.value)} required maxLength={64} placeholder="用于登录的用户名" /></span></label>
    <label>密码<span className="ll-field"><KeyRound size={17} />
      <input type="password" value={secret} autoComplete="new-password" onChange={e => setSecret(e.target.value)} required maxLength={512} placeholder="至少 8 位" /></span></label>
    <label>姓名<span className="ll-field"><UserRound size={17} />
      <input value={displayName} onChange={e => setDisplayName(e.target.value)} maxLength={128} placeholder="显示名称（可选，默认同账号）" /></span></label>
    <label>邮箱<span className="ll-field"><Mail size={17} />
      <input value={email} onChange={e => setEmail(e.target.value)} maxLength={128} placeholder="用于自动匹配服务器账号（可选）" /></span></label>
    <label>学号<span className="ll-field"><UserRound size={17} />
      <input value={studentId} onChange={e => setStudentId(e.target.value)} maxLength={64} placeholder="用于自动匹配服务器账号（可选）" /></span></label>
    {error && <p role="alert" className="ll-problem">{error}</p>}
    <button type="submit" className="ll-go" disabled={busy || !code.trim() || !username.trim() || !secret}>
      {busy ? '注册中…' : '注册'}<ArrowRight size={17} />
    </button>
  </form>;
}
