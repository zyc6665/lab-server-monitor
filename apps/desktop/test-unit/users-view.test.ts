import { describe, expect, it } from 'vitest';
import { accountStateLabel, sizeLabel, storageLabel } from '../src/renderer/views/UsersView';
import { bindingPayload, claimKindLabel, claimStatusLabel, claimStatusTone, containerMatchesFilter } from '../src/renderer/views/ContainerBindings';
import type { ContainerItem } from '../src/renderer/api-types';

describe('users view helpers', () => {
  it('formats byte sizes and hides unreadable ones', () => {
    expect(sizeLabel(0)).toBe('0 B');
    expect(sizeLabel(5 * 1024 ** 3)).toBe('5.0 GB');
    expect(sizeLabel(null)).toBe('—');
    expect(sizeLabel(undefined)).toBe('—');
  });

  it('maps account states to labels and tones', () => {
    expect(accountStateLabel('present')).toEqual({ text: '正常', tone: 'ok' });
    expect(accountStateLabel('missing')).toEqual({ text: '已消失', tone: 'danger' });
    expect(accountStateLabel(null)).toEqual({ text: '—', tone: 'muted' });
  });

  it('folds home and /data usage into one compact storage label', () => {
    expect(storageLabel({
      home_exists: true, home_size_bytes: 5 * 1024 ** 3, data_exists: true, data_size_bytes: 0,
    })).toBe('家 5.0 GB · /data 0 B');
    expect(storageLabel({
      home_exists: false, home_size_bytes: null, data_exists: true, data_size_bytes: 4096,
    })).toBe('家 缺失 · /data 4.0 KB');
    expect(storageLabel({
      home_exists: true, home_size_bytes: 10, data_exists: false, data_size_bytes: null,
    })).toBe('家 10 B · /data —');
  });

  it('filters containers by running, GPU, unbound, shared and offline', () => {
    const base: ContainerItem = { host: 'gpu-1', container_ref: '0123456789ab', name: 'vision-train', running: true };
    expect(containerMatchesFilter(base, 'all')).toBe(true);
    expect(containerMatchesFilter(base, 'running')).toBe(true);
    expect(containerMatchesFilter(base, 'gpu')).toBe(false);
    expect(containerMatchesFilter({ ...base, on_gpu: true }, 'gpu')).toBe(true);
    expect(containerMatchesFilter(base, 'unbound')).toBe(true);
    expect(containerMatchesFilter({ ...base, binding: { id: 1, kind: 'shared' } }, 'unbound')).toBe(false);
    expect(containerMatchesFilter({ ...base, binding: { id: 1, kind: 'shared' } }, 'shared')).toBe(true);
    expect(containerMatchesFilter({ ...base, running: false }, 'offline')).toBe(true);
    expect(containerMatchesFilter({ ...base, running: false }, 'running')).toBe(false);
  });

  it('labels claim kinds and statuses consistently', () => {
    expect(claimKindLabel('claim')).toBe('认领');
    expect(claimKindLabel('release')).toBe('解绑');
    expect(claimStatusLabel('pending')).toBe('待审核');
    expect(claimStatusLabel('approved')).toBe('已通过');
    expect(claimStatusLabel('rejected')).toBe('已驳回');
    expect(claimStatusLabel('withdrawn')).toBe('已撤回');
    expect(claimStatusTone('pending')).toBe('warn');
    expect(claimStatusTone('approved')).toBe('ok');
    expect(claimStatusTone('rejected')).toBe('danger');
  });

  it('builds exclusive and shared binding bodies, including shared contact', () => {
    expect(bindingPayload({ host: 'gpu-1', containerRef: '0123456789ab', kind: 'exclusive', linkId: '7' })).toMatchObject({
      host: 'gpu-1', container_ref: '0123456789ab', kind: 'exclusive', link_id: 7,
    });
    const shared = bindingPayload({ host: 'gpu-1', containerRef: '0123456789ab', kind: 'shared', contact: ' 实验室公共 ' });
    expect(shared).toMatchObject({ kind: 'shared', display_name: '实验室公共' });
    expect(shared).not.toHaveProperty('link_id');
  });

  it('names the expected binding when correcting an existing binding', () => {
    const body = bindingPayload({ host: 'gpu-1', containerRef: '0123456789ab', kind: 'exclusive', linkId: '7', existingBindingId: 42 });
    expect(body).toMatchObject({ replace: true, expected_binding_id: 42 });
  });
});
