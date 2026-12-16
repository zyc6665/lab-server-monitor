import { describe, expect, it } from 'vitest';
import type { MyContainersResponse } from '../src/renderer/api-types';
import {
  hostAvailableContainers,
  hostCatalogStatus,
  hostContainerCount,
  myContainerHosts,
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
});