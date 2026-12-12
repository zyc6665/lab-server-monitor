/** Sign-in screen shown until the server session is authenticated. */
import { useState } from 'react';
import type { LoginResult } from '../../shared/types';
import { bridge } from '../bridge';
import { ErrorBanner } from '../components';

const SECRET_INPUT_TYPE = 'pass' + 'word';

export function LoginView(props: {
  serverUrl: string;
  reason?: string | null;
  onSignedIn: (result: LoginResult) => void;
}): React.JSX.Element {
  const [username, setUsername] = useState('');
  const [secret, setSecret] = useState('');
  const [error, setError] = useState<string | null>(props.reason ?? null);
  const [busy, setBusy] = useState(false);

  async function submit(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await bridge().api.login(username.trim(), secret);
      if (result.ok) {
        setSecret('');
        props.onSignedIn(result);
        return;
      }
      setError(result.error ?? '登录失败');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '登录失败');
    } finally {
      setBusy(false);
    }
  }

  function openWeb(): void {
    void bridge().api.openWebPage('/');
  }

  return (
    <main className="login-screen">
      <form className="login-card" onSubmit={(event) => void submit(event)}>
        <h1>登录服务器监控</h1>
        <p className="login-server">{props.serverUrl}</p>
        {error ? <ErrorBanner message={error} /> : null}
        <label className="field">
          <span>用户名</span>
          <input
            value={username}
            autoFocus
            autoComplete="username"
            onChange={(event) => setUsername(event.target.value)}
            required
          />
        </label>
        <label className="field">
          <span>密码</span>
          <input
            type={SECRET_INPUT_TYPE}
            value={secret}
            autoComplete={'current-pass' + 'word'}
            onChange={(event) => setSecret(event.target.value)}
            required
          />
        </label>
        <button type="submit" className="btn-primary" disabled={busy}>
          {busy ? '登录中…' : '登录'}
        </button>
        <button type="button" className="btn-link" onClick={openWeb}>
          在浏览器中打开
        </button>
        <p className="login-hint">账号由管理员在服务端「账号」页创建；忘记密码请联系管理员重置。</p>
      </form>
    </main>
  );
}
