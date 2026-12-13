import {
  Bell, CalendarClock, Layers3, LayoutDashboard, LogOut, PanelLeftClose,
  PanelLeftOpen, Server, Settings2, SlidersHorizontal, UserRoundCog,
} from 'lucide-react';
import type { Identity } from '../shared/types';
import { roleLabel } from './home';
import type { NavGroup, Screen } from './nav';

const icons = {
  home: LayoutDashboard, alerts: Bell, hosts: Server, compute: Layers3,
  tasks: CalendarClock, settings: SlidersHorizontal, profile: UserRoundCog,
};

export function Navigation(props: {
  identity: Identity;
  groups: NavGroup[];
  screen: Screen;
  compact: boolean;
  onToggle(): void;
  onNavigate(screen: Screen): void;
  onSettings(): void;
  onLogout(): void;
}): React.JSX.Element {
  const { identity, compact } = props;
  const Toggle = compact ? PanelLeftOpen : PanelLeftClose;
  const toggleLabel = compact ? '展开导航' : '收起导航';
  const user = identity.username;
  return <aside className="ll-rail">
    <nav aria-label="主导航">
      {props.groups.map(group => {
        const id = group.items[0]!.id;
        const Icon = id in icons ? icons[id as keyof typeof icons] : Server;
        const selected = group.items.some(item => item.id === props.screen);
        return <div key={id}>
          {group.section && <div className="ll-section">{group.section}</div>}
          <button type="button" className="ll-nav" title={group.label} aria-label={group.label}
            aria-current={selected ? 'page' : undefined} onClick={() => props.onNavigate(id)}>
            <Icon /><span>{group.label}</span>
          </button>
        </div>;
      })}
    </nav>
    <button type="button" className="ll-nav" title={toggleLabel} aria-label={toggleLabel} onClick={props.onToggle}>
      <Toggle /><span>{toggleLabel}</span>
    </button>
    <button type="button" className="ll-nav" title="客户端设置" aria-label="客户端设置" onClick={props.onSettings}>
      <Settings2 /><span>客户端设置</span>
    </button>
    <div className="ll-person" title={user + ' · ' + roleLabel(identity)}>
      <b>{Array.from(user)[0]?.toUpperCase()}</b>
      <span>{user}<small>{roleLabel(identity)}</small></span>
    </div>
    <button type="button" className="ll-nav" title="退出登录" aria-label="退出登录" onClick={props.onLogout}>
      <LogOut /><span>退出登录</span>
    </button>
  </aside>;
}

export function Subnav(props: {
  group: NavGroup | undefined; screen: Screen; onNavigate(screen: Screen): void;
}): React.JSX.Element | null {
  const { group } = props;
  if (!group || group.items.length < 2) return null;
  return <nav className="ll-tabs" aria-label={group.label}>
    {group.items.map(item => <button key={item.id} type="button" aria-current={item.id === props.screen ? 'page' : undefined}
      onClick={() => props.onNavigate(item.id)}>{item.label}</button>)}
  </nav>;
}
