import { describe, expect, it } from 'vitest';
import type { Identity } from '../src/shared/types';
import {
  ALERT_STATUS_FILTERS,
  alertStatusLabel,
  alertsPath,
  hostPath,
  isFleetWide,
  isUnreadForMember,
  navItems,
  severityLabel,
  severityTone,
} from '../src/renderer/nav';
import { percentValue } from '../src/renderer/views/HostDetailView';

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
  it('gives administrators and operators the fleet screens', () => {
    expect(navItems(identity()).map((item) => item.id)).toEqual(['home', 'alerts', 'hosts', 'tasks']);
    expect(navItems(identity({ role: 'admin' }))[0].label).toBe('待办总览');
    expect(navItems(identity({ role: 'operator' }))[0].label).toBe('集群状态');
    expect(isFleetWide(identity({ role: 'operator' }))).toBe(true);
  });

  it('limits self-scoped members to their own server and alerts', () => {
    const member = identity({ role: 'viewer', scope: 'self', view_mode: 'user' });
    expect(navItems(member).map((item) => item.id)).toEqual(['home', 'alerts']);
    expect(navItems(member)[0].label).toBe('我的服务器');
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

  it('treats an alert without read_at as unread for members', () => {
    expect(isUnreadForMember({ read_at: null })).toBe(true);
    expect(isUnreadForMember({ read_at: '2026-01-01T00:00:00Z' })).toBe(false);
    expect(isUnreadForMember({})).toBe(true);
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
