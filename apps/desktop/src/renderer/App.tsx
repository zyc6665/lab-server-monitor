/** Renderer shell: boot, sign-in, navigation rail and the role-specific views. */
import { useEffect, useState } from 'react';
import type { Identity, LoginResult } from '../shared/types';
import { bridge, hasBridge } from './bridge';
import { ErrorBanner, Loading, Pill, TitleBar } from './components';
import { homeFor, roleLabel } from './home';
import { feedStateLabel, useFeedEvents, useFeedState } from './events';
import { isFleetWide, navItems, severityLabel, severityTone, type Screen } from './nav';
import { lastSyncLabel, useSyncState } from './sync';
import { AdminHome } from './views/AdminHome';
import { AlertsView } from './views/AlertsView';
import { AuditView } from './views/AuditView';
import { ComputeView } from './views/ComputeView';
import { DiskHealthView } from './views/DiskHealthView';
import { InventoryView } from './views/InventoryView';
import { HostDetailView } from './views/HostDetailView';
import { HostsView } from './views/HostsView';
import { LoginView } from './views/LoginView';
import { MemberHome } from './views/MemberHome';
import { OperationsView } from './views/OperationsView';
import { OperatorHome } from './views/OperatorHome';
import { ProfileView } from './views/ProfileView';
import { ReportsView } from './views/ReportsView';
import { SettingsView } from './views/SettingsView';
import { SettingsView as FleetSettingsView } from './views/SettingsView2';
import { AccessView } from './views/AccessView';
import { TerminalView } from './views/TerminalView';
import { SlurmView } from './views/SlurmView';
import { TasksView } from './views/TasksView';
import { UsersView } from './views/UsersView';

type Phase = 'loading' | 'login' | 'ready' | 'broken';

/** A transient in-app banner for stream events (alerts, task failures). */
interface Toast {
  id: number;
  title: string;
  text: string;
  tone: 'danger' | 'warn' | 'muted';
}

let toastSeq = 0;

export function App(): React.JSX.Element {
  const [phase, setPhase] = useState<Phase>(hasBridge() ? 'loading' : 'broken');
  const [identity, setIdentity] = useState<Identity | null>(null);
  const [serverUrl, setServerUrl] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [screen, setScreen] = useState<Screen>('home');
  const [hostName, setHostName] = useState<string | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const feedState = useFeedState();
  const sync = useSyncState();
  const staleSince = lastSyncLabel(sync.lastOkAt);

  // Alert and task events raise a short in-app banner; the OS notification is
  // raised by the main process, so this only covers the focused window.
  useFeedEvents((event) => {
    if (event.type !== 'alert' && !(event.type === 'task' && event['ok'] === false)) return;
    const host = typeof event['host'] === 'string' ? event['host'] : '';
    const name = typeof event['name'] === 'string' ? event['name'] : '';
    const title =
      event.type === 'alert'
        ? `${severityLabel(String(event['severity'] ?? 'info'))} · ${host || '告警'}`
        : `任务失败 · ${name}`;
    const text =
      event.type === 'alert'
        ? String(event['title'] ?? '')
        : String(event['error'] ?? '定时任务执行失败');
    const tone = event.type === 'alert' ? severityTone(String(event['severity'] ?? 'info')) : 'danger';
    const id = ++toastSeq;
    setToasts((current) => [...current.slice(-2), { id, title, text, tone }]);
    setTimeout(() => setToasts((current) => current.filter((toast) => toast.id !== id)), 8_000);
  });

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
        {ready ? (
          <span
            className={`feed-pill feed-${feedState}`}
            title="中心服务事件流：断开时仍每 30 秒轮询，数据不会丢失"
          >
            {feedStateLabel(feedState)}
          </span>
        ) : null}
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
          {ready && (sync.failing || feedState !== 'open') ? (
            <div className={`connection-banner${sync.failing ? ' is-error' : ''}`} role="status">
              <strong>{sync.failing ? '暂时无法从中心服务获取数据' : '实时事件流已断开'}</strong>
              <span>
                {sync.failing
                  ? '正在自动重试，写入操作可能失败。'
                  : '正在按 30 秒轮询兜底，告警和新采集结果可能稍晚出现。'}
                {' '}最后同步 {staleSince}，当前显示的是当时的快照。
              </span>
            </div>
          ) : null}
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
            ) : screen === 'users' && fleetWide ? (
              <UsersView canRefresh={identity.role === 'admin'} canWrite={identity.role === 'admin'} />
            ) : screen === 'compute' && fleetWide ? (
              <ComputeView />
            ) : screen === 'disk' && fleetWide ? (
              <DiskHealthView />
            ) : screen === 'inventory' && fleetWide ? (
              <InventoryView />
            ) : screen === 'reports' && fleetWide ? (
              <ReportsView />
            ) : screen === 'slurm' && fleetWide ? (
              <SlurmView />
            ) : screen === 'audit' && identity.role === 'admin' ? (
              <AuditView />
            ) : screen === 'access' && identity.role === 'admin' ? (
              <AccessView />
            ) : screen === 'settings' && identity.role === 'admin' ? (
              <FleetSettingsView />
            ) : screen === 'terminal' && identity.role === 'admin' ? (
              <TerminalView />
            ) : screen === 'profile' ? (
              <ProfileView username={identity.username} />
            ) : screen === 'tasks' && fleetWide ? (
              <TasksView />
            ) : screen === 'operations' && identity.role === 'admin' ? (
              <OperationsView
                identity={identity}
                onOpenHost={openHost}
                onNavigate={(next) => {
                  setHostName(null);
                  setScreen(next);
                }}
              />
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

      {toasts.length > 0 ? (
        <div className="toast-stack" aria-live="polite">
          {toasts.map((toast) => (
            <div key={toast.id} className={`toast toast-${toast.tone}`}>
              <strong>{toast.title}</strong>
              <span>{toast.text}</span>
            </div>
          ))}
        </div>
      ) : null}

      {settingsOpen ? (
        <SettingsView
          currentUrl={serverUrl}
          currentOrigin={originOf(serverUrl)}
          onClose={() => setSettingsOpen(false)}
        />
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
