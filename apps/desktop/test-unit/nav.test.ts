import { describe, expect, it } from 'vitest';
import type { Identity } from '../src/shared/types';
import {
  ALERT_STATUS_FILTERS,
  alertStatusLabel,
  alertsPath,
  hostPath,
  isFleetWide,
  navItems,
  navigationFor,
  severityLabel,
  severityTone,
} from '../src/renderer/nav';
import { percentValue } from '../src/renderer/views/HostDetailView';
import { feedStateLabel } from '../src/renderer/events';
import { isOverdue } from '../src/renderer/views/OperationsView';

function identity(overrides: Partial<Identity> = {}): Identity {
  return {
    logged_in: true,
    username: 'alice',
    role: 'admin',
    scope: 'all',
    member_id: null,
    view_mode: 'admin',
    csrf_token: 't',
    ...overrides,
  };
}

describe('navigation model', () => {
  it('groups every authorized page exactly once, even with restricted admin scope', () => {
    for (const user of [identity(), identity({ role: 'operator' }), identity({ role: 'viewer' }),
      identity({ scope: 'self' }), identity({ view_mode: 'user' })]) {
      const groups = navigationFor(user);
      expect(groups.every(group => group.items.length > 0)).toBe(true);
      expect(groups.flatMap(group => group.items.map(item => item.id)).sort())
        .toEqual(navItems(user).map(item => item.id).sort());
    }
    expect(navigationFor(identity()).map(group => group.label))
      .toEqual(['监控大屏', '工作台', '告警中心', '我的工作台', '主机清单', '资源监控', '任务与报表', '系统管理']);
  });

  it('gives administrators and operators the fleet screens and personal workspace', () => {
    expect(navItems(identity()).map((item) => item.id)).toEqual([
      'home',
      'alerts',
      'hosts',
      'users',
      'compute',
      'disk',
      'inventory',
      'tasks',
      'reports',
      'slurm',
      'my',
      'containers',
      'profile',
      'audit',
      'operations',
      'queue',
      'access',
      'settings',
      'terminal',
    ]);
    expect(navItems(identity({ role: 'admin' }))[0].label).toBe('监控大屏');
    expect(navItems(identity({ role: 'operator' }))[0].label).toBe('集群状态');
    expect(navItems(identity({ role: 'operator' })).map((item) => item.id)).toContain('my');
    expect(navItems(identity({ role: 'operator' })).map((item) => item.id)).toContain('containers');
    expect(navItems(identity({ role: 'operator' })).map((item) => item.id)).toContain('profile');
    expect(isFleetWide(identity({ role: 'operator' }))).toBe(true);
  });

  it('gives operators the account list but not account writes', () => {
    const operator = navItems(identity({ role: 'operator' })).map((item) => item.id);
    expect(operator).toContain('users');
    expect(operator).toContain('reports');
    expect(operator).not.toContain('audit');
    expect(operator).not.toContain('access');
    expect(operator).not.toContain('settings');
    expect(navItems(identity({ role: 'viewer' })).map((item) => item.id)).toEqual(['home', 'containers', 'wall', 'alerts', 'profile']);
  });

  it('offers the operation centre to administrators only', () => {
    expect(navItems(identity({ role: 'operator' })).map((item) => item.id)).not.toContain('operations');
    const admin = navItems(identity({ role: 'admin' }));
    expect(admin.map((item) => item.id)).toContain('operations');
    expect(admin.slice(-3).map((item) => item.id)).toEqual(['access', 'settings', 'terminal']);
  });

  it('lands on the wall without repeating it in the work queue tabs', () => {
    const [landing, work] = navigationFor(identity());
    expect(landing.items).toEqual([{ id: 'home', label: '监控大屏' }]);
    expect(work.items.map(item => item.id)).toEqual(['queue', 'operations']);
  });

  it('keeps the admin landing page and queue out of restricted navigation', () => {
    expect(navItems(identity({ role: 'operator' })).map(item => item.label)).not.toContain('监控大屏');
    for (const user of [identity({ role: 'operator' }), identity({ scope: 'self' }), identity({ view_mode: 'user' })]) {
      expect(navItems(user).map(item => item.id)).not.toContain('queue');
    }
  });

  it('gives self-scoped members their server, wall, alerts and account settings', () => {
    const member = identity({ role: 'viewer', scope: 'self', view_mode: 'user' });
    expect(navItems(member).map((item) => item.id)).toEqual(['home', 'containers', 'wall', 'alerts', 'profile']);
    expect(navItems(member)[0].label).toBe('我的服务器');
    expect(navItems(member)[1].label).toBe('我的容器');
    expect(navItems(member)[2].label).toBe('监控大屏');
    expect(isFleetWide(member)).toBe(false);
  });
});

describe('alert helpers', () => {
  it('sends the selected status even when it is "all"', () => {
    expect(alertsPath({ status: 'all', range: '24h', host: '', assignee: '' })).toBe('/api/alerts?status=all&range=24h');
  });

  it('encodes host and assignee filters', () => {
    const path = alertsPath({ status: 'active', range: '7d', host: 'gpu 01', assignee: '张三' });
    expect(path).toContain('status=active');
    expect(path).toContain('range=7d');
    expect(path).toContain('host=gpu+01');
    expect(path).toContain(`assignee=${encodeURIComponent('张三')}`);
  });

  it('omits empty filters', () => {
    expect(alertsPath({ status: 'active', range: '', host: '', assignee: '' })).toBe('/api/alerts?status=active');
  });

  it('maps statuses and severities to labels and tones', () => {
    expect(ALERT_STATUS_FILTERS).toEqual(['active', 'acknowledged', 'resolved', 'all']);
    expect(alertStatusLabel('all')).toBe('全部');
    expect(severityLabel('critical')).toBe('严重');
    expect(severityTone('critical')).toBe('danger');
    expect(severityTone('warning')).toBe('warn');
    expect(severityTone('info')).toBe('muted');
  });

  it('encodes host names for the detail endpoint', () => {
    expect(hostPath('gpu 01')).toBe('/api/host/gpu%2001');
  });

});

describe('percentValue', () => {
  it('parses string percentages from disk rows', () => {
    expect(percentValue('38%')).toBe(38);
    expect(percentValue('92.5%')).toBe(92.5);
    expect(percentValue(41)).toBe(41);
    expect(percentValue('—')).toBeNull();
    expect(percentValue(null)).toBeNull();
  });
});

describe('operations helpers', () => {
  it('flags deadlines in the past', () => {
    expect(isOverdue(null)).toBe(false);
    expect(isOverdue(undefined)).toBe(false);
    expect(isOverdue('not-a-date')).toBe(false);
    expect(isOverdue(new Date(Date.now() + 60_000).toISOString())).toBe(false);
    expect(isOverdue(new Date(Date.now() - 60_000).toISOString())).toBe(true);
  });
});

describe('feed state label', () => {
  it('describes every connection state', () => {
    expect(feedStateLabel('open')).toBe('实时已连接');
    expect(feedStateLabel('connecting')).toBe('正在连接');
    expect(feedStateLabel('offline')).toBe('实时断开·轮询中');
  });
});
