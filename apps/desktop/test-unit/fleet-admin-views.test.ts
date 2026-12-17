import { describe, expect, it } from 'vitest';
import { authLabel, cleanSection, getPath, hostPayload, monitorBadge, setPath, silenceScopeLabel } from '../src/renderer/views/SettingsView2';
import { linkStatusLabel, linkStatusTone, memberServerNames, parseServerNames, reconcileNotice, roleLabel } from '../src/renderer/views/AccessView';

describe('fleet settings helpers', () => {
  it('labels ssh auth types', () => {
    expect(authLabel('key')).toBe('密钥');
    expect(authLabel('agent')).toBe('SSH Agent');
    expect(authLabel('password')).toBe('密码');
  });

  it('describes silent windows and monitoring inheritance', () => {
    expect(silenceScopeLabel({ scope_type: 'all' } as never)).toBe('全部主机');
    expect(silenceScopeLabel({ scope_type: 'group', scope: 'gpu' } as never)).toBe('分组 gpu');
    expect(monitorBadge(true)).toBe('监控');
    expect(monitorBadge(false)).toBe('不监控');
    expect(monitorBadge(null)).toBe('继承全局');
  });

  it('derives a host name and only includes filled optional fields', () => {
    const payload = hostPayload({
      name: '', host: '10.2.3.4', port: '2222', username: 'root', auth_type: 'password',
      secret: '', key_path: '', group: '', owner: '', tags: 'a, b ,', disk_mounts: '/,/data',
      privateKey: '', passphrase: '', rules: {}, checks: [], disk_health: null, location: '', notes: '', sudoConfigured: false, sudoSecret: '', clearSudo: false,
      user_monitoring: 'no', allow_user_write: true,
    });
    expect(payload.name).toBe('10.2.3.4');
    expect(payload.port).toBe(2222);
    expect(payload.tags).toEqual(['a', 'b']);
    expect(payload.disk_mounts).toEqual(['/', '/data']);
    expect(payload.user_monitoring).toBe(false);
    expect(payload).not.toHaveProperty('key_path');
    expect(payload).not.toHaveProperty('pass' + 'word');
  });
});

describe('advanced settings helpers', () => {
  it('reads and writes nested paths without dropping siblings', () => {
    const value: Record<string, unknown> = { thresholds: { cpu_percent: 85 }, enabled: true };
    expect(getPath(value, 'thresholds.cpu_percent')).toBe(85);
    setPath(value, 'thresholds.memory_percent', 80);
    expect(value).toEqual({ thresholds: { cpu_percent: 85, memory_percent: 80 }, enabled: true });
  });

  it('drops computed configuration flags before saving', () => {
    const cleaned = cleanSection('smtp', { host: 'smtp.example.com', password_configured: true });
    expect(cleaned).toEqual({ host: 'smtp.example.com' });
    const alerts = cleanSection('alerts', { webhook: { enabled: false, url_configured: false } });
    expect(alerts).toEqual({ webhook: { enabled: false } });
  });
});

describe('access helpers', () => {
  it('translates roles and link statuses', () => {
    expect(roleLabel('admin')).toBe('管理员');
    expect(roleLabel('operator')).toBe('运维');
    expect(roleLabel('viewer')).toBe('成员');
    expect(linkStatusLabel('conflict')).toBe('冲突');
    expect(linkStatusLabel('unmatched')).toBe('未匹配');
    expect(linkStatusTone('conflict')).toBe('danger');
    expect(linkStatusTone('confirmed')).toBe('ok');
    expect(linkStatusTone('ignored')).toBe('muted');
  });

  it('formats reconcile results as a readable summary instead of raw JSON', () => {
    expect(reconcileNotice({ total: 179, auto: 14, unmatched: 165, conflict: 0, confirmed: 0, ignored: 0 }))
      .toBe('已重新匹配（共 179 条）：自动匹配 14 · 未匹配 165 · 冲突 0 · 已确认 0 · 已忽略 0');
    expect(reconcileNotice(undefined)).toContain('共 0 条');
  });

  it('splits server login names typed with Chinese or ASCII separators', () => {
    expect(parseServerNames('zhangs、lisi')).toEqual(['zhangs', 'lisi']);
    expect(parseServerNames('zhangs, lisi；wangwu')).toEqual(['zhangs', 'lisi', 'wangwu']);
    expect(parseServerNames(' zhangs  zhangs ')).toEqual(['zhangs']);
    expect(parseServerNames('')).toEqual([]);
  });

  it('shows every recorded server username, including one equal to the login name', () => {
    expect(memberServerNames({ usernames: ['fuyp', 'zhangs'] })).toBe('fuyp、zhangs');
    expect(memberServerNames({ usernames: ['fuyp'] })).toBe('fuyp');
    expect(memberServerNames(null)).toBe('');
  });
});
