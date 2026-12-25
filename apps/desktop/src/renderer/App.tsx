/** Renderer shell: boot, sign-in, navigation rail and the role-specific views. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Identity } from '../shared/types';
import { memberNotices } from '../shared/member-notices';
import { bridge, fetchJson, formatTime, hasBridge } from './bridge';
import { ConfirmHost } from './confirm';
import { ErrorBanner, TitleBar } from './components';
import { GlobalSearch } from './GlobalSearch';
import { Moon, Search, Sun, Wrench, X } from 'lucide-react';
import { Navigation, Subnav } from './Navigation';
import { loadPreference, savePreference } from './preferences';
import { homeFor } from './home';
import { feedStateLabel, useFeedEvents, useFeedState } from './events';
import { isFleetWide, navigationFor, severityLabel, severityTone, type Screen } from './nav';
import { lastSyncLabel, resetSyncState, useSyncState } from './sync';
import { AdminHome } from './views/AdminHome';
import { AlertsView } from './views/AlertsView';
import { AuditView } from './views/AuditView';
import { ComputeView } from './views/ComputeView';
import { DiskHealthView } from './views/DiskHealthView';
import { InventoryView } from './views/InventoryView';
import { HostDetailView } from './views/HostDetailView';
import { HostsView } from './views/HostsView';
import { LaunchProgress, LoginView } from './views/LoginView';
import { MemberHome } from './views/MemberHome';
import { MemberWall } from './views/MemberWall';
import { MyContainersView } from './views/MyContainersView';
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

interface MaintenanceWindow {
  id: number;
  scope_type: string;
  scope: string | null;
  starts_at: string;
  ends_at: string;
  reason?: string | null;
  active: boolean;
}

let toastSeq = 0;

export function App(): React.JSX.Element {
  const [phase, setPhase] = useState<Phase>(hasBridge() ? 'loading' : 'broken');
  const [identity, setIdentity] = useState<Identity | null>(null);
  const [serverUrl, setServerUrl] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [screen, setScreen] = useState<Screen>('home');
  const [hostName, setHostName] = useState<string | null>(null);
  const [containerFocus, setContainerFocus] = useState<{ host: string; ref: string } | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [badges, setBadges] = useState<Partial<Record<Screen, number>>>({});
  const [maintenance, setMaintenance] = useState<MaintenanceWindow[]>([]);
  const [dismissedMaintenance, setDismissedMaintenance] = useState<number[]>([]);
  const [canRemember, setCanRemember] = useState(false);
  const [compact, setCompact] = useState(() => loadPreference('rail') === 'compact');
  const [displayMotion, setDisplayMotion] = useState(() => loadPreference('display-motion') || 'auto');
  const [dark, setDark] = useState(() => {
    const theme = loadPreference('theme');
    return theme ? theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  });
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  }, [dark]);
  useEffect(() => {
    function onShortcut(event: KeyboardEvent): void {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        if (phase === 'ready' && identity) setSearchOpen(value => !value);
      } else if (event.key === 'Escape') {
        setSearchOpen(false);
      }
    }
    window.addEventListener('keydown', onShortcut);
    return () => window.removeEventListener('keydown', onShortcut);
  }, [phase, identity]);
  const feedState = useFeedState();
  const sync = useSyncState();
  const staleSince = lastSyncLabel(sync.lastOkAt);

  // Alert and task events raise a short in-app banner; the OS notification is
  // raised by the main process, so this only covers the focused window.
  useFeedEvents((event) => {
    if (phase !== 'ready') return;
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
        setCanRemember(!!info.canRemember);
        setNotice(info.notice || null);
        const current = info.resume === false ? null : await bridge().api.identity();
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

  function signedIn(current: Identity, message?: string): void {
    resetSyncState();
    setNotice(null);
    setIdentity(current);
    setPhase('ready');
    if (message) {
      const id = ++toastSeq;
      setToasts([{ id, title: '登录提示', text: message, tone: 'muted' }]);
      setTimeout(() => setToasts(items => items.filter(item => item.id !== id)), 8000);
    }
  }

  async function signOut(): Promise<void> {
    setSettingsOpen(false);
    setSearchOpen(false);
    setHostName(null);
    setContainerFocus(null);
    setToasts([]);
    setPhase('loading');
    try {
      await bridge().api.logout();
      setNotice(null);
    } catch {
      setNotice('退出时无法清除登录状态，请检查本机存储权限。');
    }
    resetSyncState();
    setIdentity(null);
    setBadges({});
    setMaintenance([]);
    setDismissedMaintenance([]);
    setScreen('home');
    setPhase('login');
  }

  // Poll pending approval/alert badges and upcoming maintenance windows.
  useEffect(() => {
    if (phase !== 'ready' || !identity) return undefined;
    let cancelled = false;
    const isAdmin = homeFor(identity) === 'admin';

    const pollMeta = (): void => {
      if (isAdmin) {
        fetchJson<{
          summary?: {
            alerts_active?: number;
            link_requests_pending?: number;
            container_claims_pending?: number;
          };
        }>('/api/operations')
          .then((payload) => {
            if (cancelled) return;
            const summary = payload.summary ?? {};
            const pendingApprovals = Number(summary.link_requests_pending ?? 0) + Number(summary.container_claims_pending ?? 0);
            setBadges({
              alerts: Number(summary.alerts_active ?? 0),
              access: pendingApprovals,
            });
          })
          .catch(() => undefined);
      } else {
        fetchJson<{ counts?: { active?: number } }>('/api/alerts?status=active')
          .then((payload) => {
            if (cancelled) return;
            setBadges({ alerts: Number(payload.counts?.active ?? 0) });
          })
          .catch(() => undefined);
      }

      fetchJson<{ windows?: MaintenanceWindow[] }>('/api/my/maintenance')
        .then((payload) => {
          if (!cancelled && Array.isArray(payload.windows)) {
            setMaintenance(payload.windows);
          }
        })
        .catch(() => undefined);
    };

    pollMeta();
    const timer = window.setInterval(pollMeta, 30_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [phase, identity, screen]);

  async function refreshIdentity(): Promise<void> {
    if (!hasBridge()) return;
    try {
      const current = await bridge().api.identity();
      if (current && current.logged_in) setIdentity(current);
    } catch {
      // Keep the existing identity if the probe fails transiently.
    }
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
  const member = ready && homeFor(identity) === 'member';
  const wall = ready && ((screen === 'home' && homeFor(identity) === 'admin') || (member && screen === 'wall'));

  const groups = identity ? navigationFor(identity) : [];
  const group = groups.find(g => g.items.some(item => item.id === screen));
  const activeMaintenance = maintenance.filter((item) => !dismissedMaintenance.includes(item.id));
  const themeLabel = dark ? '切换到浅色模式' : '切换到深色模式';
  return (
      <div className="app-shell ll-window" data-work={ready ? '' : undefined} data-compact={ready && compact ? '' : undefined}
        data-wall={wall ? '' : undefined} data-motion={displayMotion}>
        <TitleBar serverUrl={serverUrl}>
          {ready && <span className="ll-sync" title={serverUrl} data-feed={sync.failing ? 'offline' : feedState}>
            <i className="ll-dot" />{sync.failing ? '同步失败' : feedStateLabel(feedState)}
            {sync.lastOkAt && <span>· {staleSince} 同步</span>}
          </span>}
          <select aria-label="界面动效" title="界面动效" className="wall-motion" value={displayMotion}
            onChange={event => {
              setDisplayMotion(event.target.value);
              savePreference('display-motion', event.target.value);
            }}>
            <option value="auto">动效随系统</option>
            <option value="on">开启动效</option>
            <option value="off">关闭动效</option>
          </select>
          {ready && <button type="button" className="ll-search-trigger" title="全局搜索（Ctrl+K）" onClick={() => setSearchOpen(true)}>
            <Search size={15} strokeWidth={2} />
            <span>搜索</span>
            <kbd>Ctrl K</kbd>
          </button>}
          <button type="button" className="ll-icon" title={themeLabel} aria-label={themeLabel} onClick={() => {
            setDark(!dark);
            savePreference('theme', dark ? 'light' : 'dark');
          }}>{dark ? <Sun size={17} /> : <Moon size={17} />}</button>
        </TitleBar>

        {phase === 'loading' && <main className="ll-content"><LaunchProgress message={identity ? '正在退出登录…' : '正在载入工作空间…'} /></main>}
        {phase === 'login' && <LoginView serverUrl={serverUrl} canRemember={canRemember}
          reason={notice} onSignedIn={signedIn} onSettings={() => setSettingsOpen(true)} />}
        {ready && identity && <div className="shell">
          <Navigation groups={groups} screen={screen} badges={badges} identity={identity} compact={compact}
            onNavigate={setScreen} onSettings={() => setSettingsOpen(true)} onLogout={() => void signOut()}
            onToggle={() => {
              setCompact(!compact);
              savePreference('rail', compact ? '' : 'compact');
            }} />
          <div className="ll-workspace">
            <Subnav group={group} screen={screen} badges={badges} onNavigate={setScreen} />
            {!wall && activeMaintenance.length > 0 ? (
              <div className="maintenance-banner" role="status">
                <Wrench size={15} strokeWidth={2} className="maintenance-banner-icon" aria-hidden="true" />
                <div className="maintenance-banner-body">
                  {activeMaintenance.slice(0, 2).map((item) => {
                    const target = item.scope_type === 'all' ? '全部主机' : (item.scope || item.scope_type);
                    return (
                      <div key={item.id} className="maintenance-banner-line">
                        <span className={`pill pill-${item.active ? 'danger' : 'warn'}`}>
                          {item.active ? '维护中' : '即将维护'}
                        </span>
                        <strong>{target}</strong>
                        <span className="maintenance-banner-time">
                          {formatTime(item.starts_at)} – {formatTime(item.ends_at)}
                        </span>
                        {item.reason ? <span className="maintenance-banner-reason">· {item.reason}</span> : null}
                      </div>
                    );
                  })}
                  {activeMaintenance.length > 2 ? (
                    <span className="muted small">另有 {activeMaintenance.length - 2} 个维护窗口</span>
                  ) : null}
                </div>
                <button
                  type="button"
                  className="maintenance-banner-close"
                  aria-label="隐藏维护提示"
                  title="隐藏维护提示"
                  onClick={() => setDismissedMaintenance((prev) => [...prev, ...activeMaintenance.map((w) => w.id)])}
                >
                  <X size={14} strokeWidth={2} />
                </button>
              </div>
            ) : null}
            {!wall && (sync.failing || feedState === 'offline') ? (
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
            <div className="app-body" data-screen={screen} key={member ? 'member' : wall ? 'queue' : screen}>
              {member && <MemberHome identity={identity} onOpenHost={openHost} hidden={screen !== 'home'}
                onOpenProfile={() => setScreen('profile')}
                onNotice={(kind, host) => {
                  const id = ++toastSeq;
                  const text = memberNotices[kind];
                  setToasts(current => [...current.slice(-2), { id, title: host, text, tone: 'muted' }]);
                  setTimeout(() => setToasts(current => current.filter(toast => toast.id !== id)), 8000);
                  void bridge().memberNotice?.(kind).catch(() => undefined);
                }} />}
              {screen === 'wall' && member ? (
                <MemberWall onOpenHost={openHost} />
              ) : screen === 'my' && fleetWide ? (
                <MemberHome identity={identity} onOpenHost={openHost}
                  onOpenProfile={() => setScreen('profile')}
                  onNotice={(kind, host) => {
                    const id = ++toastSeq;
                    const text = memberNotices[kind];
                    setToasts(current => [...current.slice(-2), { id, title: host, text, tone: 'muted' }]);
                    setTimeout(() => setToasts(current => current.filter(toast => toast.id !== id)), 8000);
                    void bridge().memberNotice?.(kind).catch(() => undefined);
                  }} />
              ) : screen === 'containers' ? (
                <MyContainersView onOpenProfile={() => setScreen('profile')} />
              ) : screen === 'alerts' ? (
                <AlertsView identity={identity} canManage={fleetWide} onOpenHost={openHost} />
              ) : screen === 'hosts' && fleetWide ? (
                <HostsView canManage onOpenHost={openHost} />
              ) : screen === 'users' && fleetWide ? (
                <UsersView canRefresh={identity.role === 'admin'} canWrite={identity.role === 'admin'}
                  containerFocus={containerFocus}
                  onConsumedContainerFocus={() => setContainerFocus(null)} />
              ) : screen === 'compute' && fleetWide ? (
                <ComputeView />
              ) : screen === 'disk' && fleetWide ? (
                <DiskHealthView />
              ) : screen === 'inventory' && fleetWide ? (
                <InventoryView />
              ) : screen === 'reports' && fleetWide ? (
                <ReportsView admin={identity.role === 'admin'} />
              ) : screen === 'slurm' && fleetWide ? (
                <SlurmView />
              ) : screen === 'audit' && identity.role === 'admin' ? (
                <AuditView />
              ) : screen === 'access' && identity.role === 'admin' ? (
                <AccessView currentUsername={identity.username} />
              ) : screen === 'settings' && identity.role === 'admin' ? (
                <FleetSettingsView />
              ) : screen === 'terminal' && identity.role === 'admin' ? (
                <TerminalView />
              ) : screen === 'profile' ? (
                <ProfileView username={identity.username} role={identity.role} onRefreshIdentity={() => void refreshIdentity()} />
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
              ) : member ? null : homeFor(identity) === 'operator' ? (
                <OperatorHome
                  identity={identity}
                  onNavigate={(next) => setScreen(next)}
                  onOpenHost={openHost}
                />
              ) : (
                <AdminHome wall={wall} feedState={feedState} onOpenHost={openHost} identity={identity} onNavigate={setScreen}
                  onInspect={(host, ref) => { setContainerFocus({ host, ref }); setScreen('users'); }} />
              )}
            </div>
          </div>
          {hostName !== null && <HostDrawer name={hostName} canManage={fleetWide} onBack={() => setHostName(null)} />}
        </div>}

        {ready && identity ? <GlobalSearch
          open={searchOpen}
          identity={identity}
          groups={groups}
          onClose={() => setSearchOpen(false)}
          onNavigate={next => { setHostName(null); setScreen(next); }}
          onOpenHost={openHost}
          onSettings={() => setSettingsOpen(true)}
          onToggleTheme={() => {
            setDark(!dark);
            savePreference('theme', dark ? 'light' : 'dark');
          }}
          onLogout={() => void signOut()}
        /> : null}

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

        <ConfirmHost />
      </div>
  );
}

/** Keep the underlying list mounted so filters and scroll position survive. */
function HostDrawer(props: { name: string; canManage: boolean; onBack(): void }): React.JSX.Element {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  return <dialog ref={dialog} className="ll-drawer" aria-label={props.name + ' 主机详情'}
    onCancel={props.onBack} onClick={event => {
      if (event.target === dialog.current && event.clientX < event.currentTarget.getBoundingClientRect().left) props.onBack();
    }}>
    <HostDetailView {...props} />
  </dialog>;
}

/** Origin of the connected server, or an empty string while unset. */
function originOf(serverUrl: string): string {
  try {
    return serverUrl === '' ? '' : new URL(serverUrl).origin;
  } catch {
    return '';
  }
}
