import { collectionBadge } from '../src/renderer/views/TasksView';
import { describe, expect, it } from 'vitest';
import { auditIso, auditPath } from '../src/renderer/views/AuditView';
import { gb, tierLabel } from '../src/renderer/views/ComputeView';
import { diskStatusLabel, diskStatusTone, driveHealthLabel } from '../src/renderer/views/DiskHealthView';
import { changeLabel } from '../src/renderer/views/InventoryView';
import { passwordProblem } from '../src/renderer/views/ProfileView';
import { recipientsLabel, reportStatusLabel, reportStatusTone, reportVariantLabel } from '../src/renderer/views/ReportsView';
import { slurmPath } from '../src/renderer/views/SlurmView';

describe('audit view helpers', () => {
  it('converts a local date-time to ISO and ignores invalid values', () => {
    expect(auditIso('')).toBe('');
    expect(auditIso('not-a-date')).toBe('');
    expect(auditIso('2026-01-02T03:04')).toMatch(/^2026-01-0[12]T/);
  });

  it('builds the query with only the filters that were set', () => {
    const path = auditPath({ actor: ' admin ', action: '', from: '', to: '', offset: 50 });
    expect(path).toContain('actor=admin');
    expect(path).not.toContain('action=');
    expect(path).toContain('limit=50');
    expect(path).toContain('offset=50');
  });
});

describe('compute view helpers', () => {
  it('labels tiers and formats GB', () => {
    expect(tierLabel('training')).toBe('训练');
    expect(tierLabel('unknown')).toBe('通用');
    expect(gb(79.5)).toBe('79.5 GB');
    expect(gb('x')).toBe('—');
  });
});

describe('disk health helpers', () => {
  it('maps host statuses to labels and tones', () => {
    expect(diskStatusLabel('ok')).toBe('正常');
    expect(diskStatusLabel('no_storcli')).toBe('未安装 storcli');
    expect(diskStatusTone('warning')).toBe('warn');
    expect(diskStatusTone('critical')).toBe('danger');
    expect(driveHealthLabel('failed')).toBe('故障');
  });
});

describe('inventory helpers', () => {
  it('words each kind of drift', () => {
    expect(changeLabel({ name: 'A100', change: 'added' })).toBe('A100 新增');
    expect(changeLabel({ name: 'driver', change: 'updated', from: '535', to: '550' })).toBe('driver 535 → 550');
  });
});

describe('report helpers', () => {
  it('labels variants and statuses', () => {
    expect(reportVariantLabel('weekly')).toBe('周报');
    expect(reportVariantLabel('other')).toBe('other');
    expect(reportStatusTone('sent')).toBe('ok');
    expect(reportStatusLabel('error')).toBe('发送失败');
    expect(reportStatusTone('error')).toBe('danger');
    expect(recipientsLabel(['a@x', 'b@x'])).toBe('a@x、b@x');
    expect(recipientsLabel(null)).toBe('—');
  });
});

describe('profile credential validation', () => {
  it('requires the current credential, eight characters and a matching confirmation', () => {
    expect(passwordProblem('', 'abcdefgh', 'abcdefgh')).toBe('请输入当前密码');
    expect(passwordProblem('old', 'short', 'short')).toBe('新密码长度至少 8 位');
    expect(passwordProblem('old', 'abcdefgh', 'abcdefgi')).toBe('两次输入的新密码不一致');
    expect(passwordProblem('old', 'abcdefgh', 'abcdefgh')).toBeNull();
  });
});

describe('slurm helper', () => {
  it('encodes the selected host', () => {
    expect(slurmPath('')).toBe('/api/slurm');
    expect(slurmPath('gpu 01')).toBe('/api/slurm?host=gpu%2001');
  });
});

it('only shows failed collections in red', () => {
  expect(collectionBadge('done').text).toBe('成功');
  expect(collectionBadge('ok').text).toBe('成功');
  expect(collectionBadge('pending').text).toBe('排队中');
  expect(collectionBadge('unknown').tone).toBe('muted');
  expect(collectionBadge('error').tone).toBe('danger');
});
