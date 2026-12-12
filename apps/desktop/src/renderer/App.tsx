/** Renderer shell: boot, sign-in, navigation rail and the role-specific views. */
import { useEffect, useState } from 'react';
import type { Identity, LoginResult } from '../shared/types';
import { bridge, hasBridge } from './bridge';
import { ErrorBanner, Loading, Pill, TitleBar } from './components';
import { homeFor, roleLabel } from './home';
import { isFleetWide, navItems, type Screen } from './nav';
import { AdminHome } from './views/AdminHome';
import { AlertsView } from './views/AlertsView';
import { HostDetailView } from './views/HostDetailView';
import { HostsView } from './views/HostsView';
import { LoginView } from './views/LoginView';
import { MemberHome } from './views/MemberHome';
import { OperatorHome } from './views/OperatorHome';
import { SettingsView } from './views/SettingsView';
import { TasksView } from './views/TasksView';

type Phase = 'loading' | 'login' | 'ready' | 'broken';

export function App(): React.JSX.Element {
  const [phase, setPhase] = useState<Phase>(hasBridge() ? 'loading' : 'broken');
  const [identity, setIdentity] = useState<Identity | null>(null);
  const [serverUrl, setServerUrl] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [screen, setScreen] = useState<Screen>('home');
  const [hostName, setHostName] = useState<string | null>(null);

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
    setScreen('home');
    setHostName(null);
  }

  function openHost(name: string): void {
    setHostName(name);
  }

  if (phase === 'broken') {
    return (
      <main className="boot-error">
        <ErrorBanner message="桌面渲染层未初始化，请重新安装应用。" />
      </main>
    );
  }

  const ready = phase === 'ready' && identity !== null;
  const fleetWide = identity !== null && isFleetWide(identity);

  return (
    <div className="app-shell">
      <TitleBar serverUrl={serverUrl || '未连接'}>
        <button
          type="button"
          className="btn-link"
          title="查看已信任的服务器证书"
          onClick={() => setSettingsOpen(true)}
        >
          设置
        </button>
        {identity ? (
          <>
            <Pill text={roleLabel(identity)} tone="muted" />
            <span className="titlebar-user">{identity.username}</span>
            <button type="button" className="btn-link" onClick={() => void signOut()}>退出</button>
          </>
        ) : null}
      </TitleBar>

      <div className="shell">
        {ready && identity ? (
          <nav className="nav-rail" aria-label="主导航">
            {navItems(identity).map((item) => (
              <button
                key={item.id}
                type="button"
                className={`nav-item${screen === item.id && hostName === null ? ' is-active' : ''}`}
                aria-current={screen === item.id && hostName === null ? 'page' : undefined}
                onClick={() => {
                  setScreen(item.id);
                  setHostName(null);
                }}
              >
                <span className="nav-dot" aria-hidden="true" />
                {item.label}
              </button>
            ))}
          </nav>
        ) : null}

        <div className="app-body">
          {phase === 'loading' ? <Loading text="正在连接中心服务…" /> : null}
          {phase === 'login' ? (
            <LoginView serverUrl={serverUrl || '未连接'} reason={notice} onSignedIn={signedIn} />
          ) : null}
          {ready && identity ? (
            hostName !== null ? (
              <HostDetailView
                name={hostName}
                canManage={fleetWide}
                onBack={() => setHostName(null)}
              />
            ) : screen === 'alerts' ? (
              <AlertsView identity={identity} canManage={fleetWide} onOpenHost={openHost} />
            ) : screen === 'hosts' && fleetWide ? (
              <HostsView canManage onOpenHost={openHost} />
            ) : screen === 'tasks' && fleetWide ? (
              <TasksView />
            ) : homeFor(identity) === 'member' ? (
              <MemberHome identity={identity} onOpenHost={openHost} />
            ) : homeFor(identity) === 'operator' ? (
              <OperatorHome
                identity={identity}
                onNavigate={(next) => setScreen(next)}
                onOpenHost={openHost}
              />
            ) : (
              <AdminHome identity={identity} onNavigate={(next) => setScreen(next)} />
            )
          ) : null}
        </div>
      </div>

      {settingsOpen ? (
        <SettingsView currentOrigin={originOf(serverUrl)} onClose={() => setSettingsOpen(false)} />
      ) : null}
    </div>
  );
}

/** Origin of the connected server, or an empty string while unset. */
function originOf(serverUrl: string): string {
  try {
    return serverUrl === '' ? '' : new URL(serverUrl).origin;
  } catch {
    return '';
  }
}
