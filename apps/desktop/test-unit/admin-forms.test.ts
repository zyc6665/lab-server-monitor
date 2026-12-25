import { describe, expect, it } from 'vitest';
import { draftFromHost, hostPayload } from '../src/renderer/views/SettingsView2';
import { parseRules, parseChecks } from '../src/renderer/views/HostMonitoring';
import { profilePayload } from '../src/renderer/views/AccessMembers';
import { planBody, jobText } from '../src/renderer/views/BulkAccounts';
import {
  formatCredentialText,
  generateStrongPassword,
  suggestLinuxAccount,
  validateLinuxAccountName,
  validateLinuxPassword,
} from '../src/renderer/password-utils';
import { apiOperation } from '../src/renderer/users-admin';
import type { HostEntry } from '../src/renderer/api-types';

const check = { name: 'web', type: 'http', target: 'http://localhost', timeout_seconds: 3, expected: '200-299', enabled: false };
const host: HostEntry = {
  name: 'lab', host: 'lab.local', auth_type: 'key', port: 22, username: 'monitor', key_path: '/id', group: 'lab',
  tags: ['A'], disk_mounts: ['/'], owner: '王', location: 'B2', notes: '保留', user_monitoring: false, allow_user_write: true,
  checks: [check], disk_health: { enabled: true }, alert_rules: { cpu_percent: 81.5, consecutive_periods: 3 },
  sudo_configured: true, credential_configured: false, key_configured: true,
};

describe('host settings', () => {
  it('preserves per-host fields and never serializes configured flags or hidden secrets', () => {
    const body = hostPayload({ ...draftFromHost(host), secret: 'unused' });
    expect(body).toMatchObject({ checks: [check], disk_health: host.disk_health, alert_rules: host.alert_rules,
      owner: host.owner, location: host.location, notes: host.notes, user_monitoring: false });
    expect(body).not.toHaveProperty('sudo_configured');
    expect(body).not.toHaveProperty('pass' + 'word');
    expect(body).not.toHaveProperty('sudo_' + 'pass' + 'word');
  });
  it('only includes key material for key authentication', () => {
    const draft = { ...draftFromHost(host), privateKey: 'example', passphrase: 'demo' };
    expect(hostPayload(draft)).toMatchObject({ private_key: 'example', passphrase: 'demo' });
    const body = hostPayload({ ...draft, auth_type: 'pass' + 'word' });
    expect(body).not.toHaveProperty('private_key');
    expect(body).not.toHaveProperty('passphrase');
    expect(body).not.toHaveProperty('key_path');
  });
  it('can remove all overrides and return to global monitoring', () => {
    expect(hostPayload({ ...draftFromHost(host), checks: [], rules: { cpu_percent: '' }, user_monitoring: '' }))
      .toMatchObject({ checks: [], alert_rules: null, user_monitoring: null });
  });
  it('enforces the server limits for percentages, temperature and consecutive periods', () => {
    expect(parseRules({ disk_temperature_c: '120', cpu_percent: '1', consecutive_periods: '10' }))
      .toEqual({ disk_temperature_c: 120, cpu_percent: 1, consecutive_periods: 10 });
    for (const fields of [{ cpu_percent: '0' }, { memory_percent: '101' }, { consecutive_periods: '1.5' }, { disk_temperature_c: '121' }])
      expect(() => parseRules(fields)).toThrow();
  });
  it('rejects duplicate names, invalid limits, timeouts and status ranges', () => {
    expect(() => parseChecks([check, { ...check, name: ' WEB ' }])).toThrow(/重复/);
    expect(() => parseChecks(Array(21).fill(check))).toThrow(/20/);
    expect(() => parseChecks([{ ...check, timeout_seconds: 31 }])).toThrow(/超时/);
    expect(() => parseChecks([{ ...check, expected: 'ok' }])).toThrow(/状态码/);
  });
});

describe('account management', () => {
  it('sends only editable member fields and supports clearing optional values', () => {
    const member = { id: 1, status: 'active', display_name: ' 王 ', email: '', identity: 'teacher', student_id: null, research_group: ' A ', cohort: null, note: null };
    expect(profilePayload(member)).toEqual({ display_name: '王', email: null, identity: 'teacher', student_id: null, research_group: 'A', cohort: null, note: null });
  });
  it('translates reset in both plan routes and isolates create-only options', () => {
    const key = 'pass' + 'word';
    expect(apiOperation('reset')).toBe(key);
    const body = planBody('reset', ['one'], [3], 'example-only', true, true);
    expect(body).toEqual({ operation: key, [key]: 'example-only', host_names: ['one'], member_ids: [3] });
    expect(planBody('disable', ['one'], [3], 'unused', true, true)).toEqual({ operation: 'disable', host_names: ['one'], member_ids: [3] });
    expect(planBody('create', ['one'], [3], 'example-only', false, true)).toMatchObject({ with_data: true, with_docker: false });
  });
  it('requires explicit targets and a 12-char ASCII credential for bulk create and reset', () => {
    expect(() => planBody('create', [], [1], 'example-only', true, true)).toThrow();
    expect(() => planBody('enable', ['one'], [], '', false, false)).toThrow();
    expect(() => planBody('reset', ['one'], [1], '', false, false)).toThrow();
    expect(() => planBody('create', ['one'], [1], 'short123', true, true)).toThrow(/12/);
  });
  it('generates and validates Linux passwords, account names and onboarding credentials', () => {
    const generated = generateStrongPassword(16);
    expect(generated).toHaveLength(16);
    expect(validateLinuxPassword(generated)).toBeNull();
    expect(validateLinuxPassword('too-short')).not.toBeNull();
    expect(validateLinuxPassword('bad:colon1234')).not.toBeNull();
    expect(validateLinuxPassword('has space 1234')).not.toBeNull();
    expect(validateLinuxAccountName('zhangsan_01')).toBeNull();
    expect(validateLinuxAccountName('ZhangSan')).not.toBeNull();
    expect(validateLinuxAccountName('root')).not.toBeNull();
    expect(suggestLinuxAccount(['张三', 'ZhangSan'])).toBe('zhangsan');
    const text = formatCredentialText({
      title: 'ok',
      displayName: '张三',
      platformUrl: 'https://lab.example:18443',
      loginUsername: 'zhangsan',
      platformPassword: generated,
      serverAccount: 'zhangsan',
      serverPassword: generated,
      hosts: ['A100', '4090'],
    });
    expect(text).toContain('A100、4090');
    expect(text).toContain('与平台初始密码相同');
  });
  it('distinguishes waiting, failed and never-executed jobs', () => {
    expect(jobText(null, false)).toBe('待执行');
    expect(jobText(null, true)).toBe('未执行');
    expect(jobText({ state: 'done', ok: false, error: 'timeout' }, true)).toContain('timeout');
  });
});
