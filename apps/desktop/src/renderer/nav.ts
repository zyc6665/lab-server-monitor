/**
 * Desktop navigation model: which screens a signed-in identity may open, and
 * the query strings the alert screen builds.
 *
 * The server enforces the same split (see `homeFor`), so this module only
 * mirrors it — it is not the security boundary.
 */
import type { Identity } from '../shared/types';
import { homeFor } from './home';

/** Top-level screens in the desktop shell. */
export type Screen =
  | 'home'
  | 'my'
  | 'alerts'
  | 'hosts'
  | 'users'
  | 'compute'
  | 'disk'
  | 'inventory'
  | 'tasks'
  | 'reports'
  | 'slurm'
  | 'audit'
  | 'operations'
  | 'queue'
  | 'access'
  | 'settings'
  | 'terminal'
  | 'wall'
  | 'containers'
  | 'profile';

/** One item in the navigation rail. */
export interface NavItem {
  id: Screen;
  label: string;
}

/** Navigation rail entries for one identity. */
export function navItems(identity: Identity): NavItem[] {
  const kind = homeFor(identity);
  if (kind === 'member') {
    return [
      { id: 'home', label: '我的服务器' },
      { id: 'containers', label: '我的容器' },
      { id: 'wall', label: '监控大屏' },
      { id: 'alerts', label: '我的告警' },
      { id: 'profile', label: '账号设置' },
    ];
  }
  const items: NavItem[] = [
    { id: 'home', label: kind === 'operator' ? '集群状态' : '监控大屏' },
    { id: 'alerts', label: '告警' },
    { id: 'hosts', label: '主机' },
    { id: 'users', label: '服务器用户' },
    { id: 'compute', label: '算力概览' },
    { id: 'disk', label: '磁盘健康' },
    { id: 'inventory', label: '资产清单' },
    { id: 'tasks', label: '任务' },
    { id: 'reports', label: '报表' },
    { id: 'slurm', label: 'Slurm 队列' },
    { id: 'my', label: '我的服务器' },
    { id: 'containers', label: '我的容器' },
    { id: 'profile', label: '账号设置' },
  ];
  // `/api/system/audit` and `/api/operations` are admin-only on the server;
  // operators get the same operational picture without those two screens.
  if (kind === 'admin') {
    items.push(
      { id: 'audit', label: '审计日志' },
      { id: 'operations', label: '操作中心' },
      { id: 'queue', label: '待办总览' },
      { id: 'access', label: '用户与权限' },
      { id: 'settings', label: '设置' },
      { id: 'terminal', label: '终端' },
    );
  }
  return items;
}

const groups: { label: string; screens: Screen[]; section?: string }[] = [
  { label: '工作台', screens: ['queue', 'operations'] },
  { label: '告警中心', screens: ['alerts'] },
  { section: '个人', label: '我的工作台', screens: ['my', 'containers', 'profile'] },
  { section: '集群', label: '主机清单', screens: ['hosts', 'users', 'terminal'] },
  { label: '资源监控', screens: ['compute', 'disk', 'inventory', 'slurm'] },
  { label: '任务与报表', screens: ['tasks', 'reports'] },
  { section: '管理', label: '系统管理', screens: ['settings', 'access', 'audit'] },
];

export interface NavGroup {
  label: string;
  section?: string;
  items: NavItem[];
}

/** Group only the pages already permitted by the server identity. */
export function navigationFor(identity: Identity): NavGroup[] {
  const allowed = navItems(identity);
  if (!isFleetWide(identity)) return allowed.map(item => ({ label: item.label, items: [item] }));
  const [landing] = allowed;
  return [{ label: landing.label, items: [landing] }, ...groups.map(({ screens, ...group }) => ({
    ...group,
    items: screens.flatMap(id => allowed.filter(item => item.id === id)),
  })).filter(group => group.items.length)];
}

/** Whether the identity may see the fleet-wide screens. */
export function isFleetWide(identity: Identity): boolean {
  return homeFor(identity) !== 'member';
}

/** Alert statuses offered by the filter tabs. */
export const ALERT_STATUS_FILTERS = ['active', 'acknowledged', 'resolved', 'all'] as const;

/** A value from `ALERT_STATUS_FILTERS`. */
export type AlertStatusFilter = (typeof ALERT_STATUS_FILTERS)[number];

/** Chinese label for an alert status filter. */
export function alertStatusLabel(status: string): string {
  switch (status) {
    case 'active':
      return '活动';
    case 'acknowledged':
      return '已确认';
    case 'resolved':
      return '已解决';
    case 'all':
      return '全部';
    default:
      return status;
  }
}

/** Chinese label for a severity value. */
export function severityLabel(severity: string): string {
  switch (severity) {
    case 'critical':
      return '严重';
    case 'warning':
      return '警告';
    case 'info':
      return '提示';
    default:
      return severity || '未知';
  }
}

/** Pill tone for a severity value. */
export function severityTone(severity: string): 'danger' | 'warn' | 'muted' {
  if (severity === 'critical') return 'danger';
  if (severity === 'warning') return 'warn';
  return 'muted';
}

/** Alert filters the user picked on the alerts screen. */
export interface AlertFilters {
  status: AlertStatusFilter;
  /** `24h` / `7d` / `30d`, or an empty string for no time window. */
  range: string;
  host: string;
  assignee: string;
}

/** Builds the `/api/alerts` query for a set of filters. */
export function alertsPath(filters: AlertFilters): string {
  const params = new URLSearchParams();
  params.set('status', filters.status);
  if (filters.range) params.set('range', filters.range);
  if (filters.host) params.set('host', filters.host);
  if (filters.assignee) params.set('assignee', filters.assignee);
  return `/api/alerts?${params.toString()}`;
}

/** Encodes a host name for a `/api/host/{name}` request. */
export function hostPath(name: string): string {
  return `/api/host/${encodeURIComponent(name)}`;
}
