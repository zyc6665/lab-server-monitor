import {
  Activity, Bell, Boxes, CalendarClock, ChartNoAxesCombined, ClipboardList, Cpu, Database, FileChartColumn,
  HardDrive, Layers3, LayoutDashboard, ListChecks, LogOut, PanelLeftClose, PanelLeftOpen, Radar,
  ScrollText, Server, Settings2, ShieldCheck, SlidersHorizontal, SquareTerminal, UserRound, UserRoundCog, UsersRound,
} from 'lucide-react';
import type { Identity } from '../shared/types';
import { roleLabel } from './home';
import type { NavGroup, Screen } from './nav';

export const screenIcons = {
  home: Radar, my: UserRound, wall: Layers3, containers: Boxes, queue: LayoutDashboard, alerts: Bell, hosts: Server, compute: Layers3,
  tasks: CalendarClock, settings: SlidersHorizontal, profile: UserRoundCog,
  users: UsersRound, terminal: SquareTerminal, disk: HardDrive, inventory: Database,
  reports: FileChartColumn, slurm: Activity, operations: ListChecks, access: ShieldCheck, audit: ScrollText,
} satisfies Record<Screen, typeof Server>;

const tabIcons: Partial<Record<Screen, typeof Server>> = { compute: Cpu, tasks: ClipboardList, queue: ChartNoAxesCombined };

export function Navigation(props: {
  identity: Identity;
  groups: NavGroup[];
  screen: Screen;
  badges?: Partial<Record<Screen, number>>;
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
        const Icon = screenIcons[id];
        const selected = group.items.some(item => item.id === props.screen);
        const badgeCount = group.items.reduce((sum, item) => sum + (props.badges?.[item.id] ?? 0), 0);
        return <div key={id}>
          {group.section && <div className="ll-section">{group.section}</div>}
          <button type="button" className="ll-nav" title={badgeCount > 0 ? `${group.label}（${badgeCount} 项待处理）` : group.label}
            aria-label={group.label} aria-current={selected ? 'page' : undefined} onClick={() => props.onNavigate(id)}>
            <Icon /><span>{group.label}</span>
            {badgeCount > 0 ? <em className="ll-nav-badge">{badgeCount > 99 ? '99+' : badgeCount}</em> : null}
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
    <button
      type="button"
      className="ll-person"
      title={`${user} · ${roleLabel(identity)}（点击打开账号设置）`}
      aria-label="打开账号设置"
      aria-current={props.screen === 'profile' ? 'page' : undefined}
      onClick={() => props.onNavigate('profile')}
    >
      <b>{Array.from(user)[0]?.toUpperCase()}</b>
      <span>{user}<small>{roleLabel(identity)}</small></span>
    </button>
    <button type="button" className="ll-nav" title="退出登录" aria-label="退出登录" onClick={props.onLogout}>
      <LogOut /><span>退出登录</span>
    </button>
  </aside>;
}

export function Subnav(props: {
  group: NavGroup | undefined;
  screen: Screen;
  badges?: Partial<Record<Screen, number>>;
  onNavigate(screen: Screen): void;
}): React.JSX.Element | null {
  const { group } = props;
  if (!group || group.items.length < 2) return null;
  return <nav className="ll-tabs" aria-label={group.label}>
    {group.items.map(item => {
      const Icon = tabIcons[item.id] ?? screenIcons[item.id];
      const badgeCount = props.badges?.[item.id] ?? 0;
      return <button key={item.id} type="button" aria-current={item.id === props.screen ? 'page' : undefined}
        onClick={() => props.onNavigate(item.id)}>
        <Icon size={15} />{item.label}
        {badgeCount > 0 ? <em className="ll-tab-badge">{badgeCount > 99 ? '99+' : badgeCount}</em> : null}
      </button>;
    })}
  </nav>;
}
