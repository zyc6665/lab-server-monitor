/** Renderer shell: boot, sign-in, and the role-specific home screen. */
import { useEffect, useState } from 'react';
import type { Identity, LoginResult } from '../shared/types';
import { bridge, hasBridge } from './bridge';
import { ErrorBanner, Loading, Pill, TitleBar } from './components';
import { homeFor, roleLabel } from './home';
import { AdminHome } from './views/AdminHome';
import { LoginView } from './views/LoginView';
import { MemberHome } from './views/MemberHome';
import { OperatorHome } from './views/OperatorHome';

type Phase = 'loading' | 'login' | 'ready' | 'broken';

export function App(): React.JSX.Element {
  const [phase, setPhase] = useState<Phase>(hasBridge() ? 'loading' : 'broken');
  const [identity, setIdentity] = useState<Identity | null>(null);
  const [serverUrl, setServerUrl] = useState('');
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!hasBridge()) return;
    let cancelled = false;
    async function boot(): Promise<void> {
      try {
        const info = await bridge().api.serverInfo();
        if (cancelled) return;
        setServerUrl(info.url);
        const current = await bridge().api.identity();
        if (cancelled) return;
        if (current && current.logged_in) {
          setIdentity(current);
          setPhase('ready');
        } else {
          setPhase('login');
        }
      } catch (cause) {
        if (cancelled) return;
        setNotice(cause instanceof Error ? cause.message : '无法连接中心服务');
        setPhase('login');
      }
    }
    void boot();
    return () => {
      cancelled = true;
    };
  }, []);

  function signedIn(result: LoginResult): void {
    if (result.identity) {
      setIdentity(result.identity);
      setPhase('ready');
      return;
    }
    void bridge().api.identity().then((current) => {
      if (current) {
        setIdentity(current);
        setPhase('ready');
      }
    });
  }

  async function signOut(): Promise<void> {
    await bridge().api.logout();
    setIdentity(null);
    setPhase('login');
  }

  if (phase === 'broken') {
    return (
      <main className="boot-error">
        <ErrorBanner message="桌面渲染层未初始化，请重新安装应用。" />
      </main>
    );
  }

  return (
    <div className="app-shell">
      <TitleBar serverUrl={serverUrl || '未连接'}>
        {identity ? (
          <>
            <Pill text={roleLabel(identity)} tone="muted" />
            <span className="titlebar-user">{identity.username}</span>
            <button type="button" className="btn-link" onClick={() => void signOut()}>退出</button>
          </>
        ) : null}
      </TitleBar>

      <div className="app-body">
        {phase === 'loading' ? <Loading text="正在连接中心服务…" /> : null}
        {phase === 'login' ? (
          <LoginView serverUrl={serverUrl || '未连接'} reason={notice} onSignedIn={signedIn} />
        ) : null}
        {phase === 'ready' && identity ? (
          homeFor(identity) === 'member' ? (
            <MemberHome identity={identity} />
          ) : homeFor(identity) === 'operator' ? (
            <OperatorHome identity={identity} />
          ) : (
            <AdminHome identity={identity} />
          )
        ) : null}
      </div>
    </div>
  );
}
