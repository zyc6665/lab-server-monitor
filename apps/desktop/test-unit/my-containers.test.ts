import { describe, expect, it } from 'vitest';
import type { MyContainersResponse } from '../src/renderer/api-types';
import {
  filterAvailableContainers,
  hostAvailableContainers,
  hostCatalogStatus,
  hostContainerCount,
  myContainerHosts,
  resolveAccountLinkId,
} from '../src/renderer/views/MyContainersView';

const data: MyContainersResponse = {
  accounts: [
    { link_id: 1, member_id: 2, display_name: '周同学', account: 'zhouyc', host: 'H100' },
    { link_id: 2, member_id: 2, display_name: '周同学', account: 'zhouyc', host: 'A100' },
  ],
  containers: [
    { id: 7, binding_id: 7, host: 'H100', name: 'train', container_ref: 'a'.repeat(12), kind: 'exclusive', running: true },
  ],
  claims: [
    { id: 1, host: 'A100', name: 'exp', display_name: '周同学', kind: 'claim', status: 'pending', created_at: '2026-12-16T00:00:00Z' },
  ],
  available: [
    { host: 'H100', container_ref: 'b'.repeat(12), name: 'train-2', on_gpu: true },
    { host: 'A100', container_ref: 'c'.repeat(12), name: 'exp-2' },
  ],
  catalogs: [
    { host: 'H100', quality: 'ok', sampled_at: 1, fresh: true },
    { host: 'A100', quality: 'ok', sampled_at: 1, fresh: false },
  ],
};

describe('my containers grouping', () => {
  it('collects hosts from linked accounts, bindings and pending claims', () => {
    expect(myContainerHosts(data)).toEqual(['A100', 'H100']);
    expect(myContainerHosts(null)).toEqual([]);
  });

  it('counts bound containers per host for the host tabs', () => {
    expect(hostContainerCount(data, 'H100')).toBe(1);
    expect(hostContainerCount(data, 'A100')).toBe(0);
    expect(hostContainerCount(data, 'missing')).toBe(0);
  });

  it('filters claimable containers and catalog status per host', () => {
    expect(hostAvailableContainers(data, 'H100')).toEqual([
      { host: 'H100', container_ref: 'b'.repeat(12), name: 'train-2', on_gpu: true },
    ]);
    expect(hostAvailableContainers(data, 'A100')).toHaveLength(1);
    expect(hostAvailableContainers(data, 'missing')).toEqual([]);
    expect(hostCatalogStatus(data, 'H100')?.fresh).toBe(true);
    expect(hostCatalogStatus(data, 'A100')?.fresh).toBe(false);
    expect(hostCatalogStatus(data, 'missing')).toBeUndefined();
  });

  it('auto-selects the only server account and keeps valid picks otherwise', () => {
    const accounts = data.accounts ?? [];
    const h100 = accounts.filter((account) => account.host === 'H100');
    expect(resolveAccountLinkId([], '')).toBe('');
    expect(resolveAccountLinkId(h100, '')).toBe('1');
    expect(resolveAccountLinkId(h100, '99')).toBe('1');
    const many = [
      { link_id: 3, member_id: 2, display_name: '甲', account: 'a', host: 'H100' },
      { link_id: 4, member_id: 2, display_name: '乙', account: 'b', host: 'H100' },
    ];
    expect(resolveAccountLinkId(many, '4')).toBe('4');
    expect(resolveAccountLinkId(many, '99')).toBe('');
    expect(resolveAccountLinkId(many, '')).toBe('');
  });

  it('filters available containers by name/ref text and the GPU toggle', () => {
    const items = hostAvailableContainers(data, 'H100')
      .concat([{ host: 'H100', container_ref: 'deadbeefcafe', name: 'Vision-Train', on_gpu: false }]);
    expect(filterAvailableContainers(items, '', false)).toHaveLength(2);
    expect(filterAvailableContainers(items, '', true).map((item) => item.name)).toEqual(['train-2']);
    expect(filterAvailableContainers(items, 'vision', false).map((item) => item.container_ref)).toEqual(['deadbeefcafe']);
    expect(filterAvailableContainers(items, 'DEADBEEF', false).map((item) => item.name)).toEqual(['Vision-Train']);
    expect(filterAvailableContainers(items, 'b'.repeat(6), true).map((item) => item.name)).toEqual(['train-2']);
    expect(filterAvailableContainers(items, 'missing', false)).toEqual([]);
  });
});