import { describe, expect, it } from 'vitest';
import { Settings2 } from 'lucide-react';
import type { HostsResponse } from '../src/renderer/api-types';
import { filterEntries, searchEntries } from '../src/renderer/GlobalSearch';
import { navigationFor } from '../src/renderer/nav';
import type { Identity } from '../src/shared/types';

const identity: Identity = {
  logged_in: true,
  username: 'alice',
  role: 'admin',
  scope: 'all',
  member_id: null,
  view_mode: 'admin',
  csrf_token: 't',
};

const hosts = [
  { name: 'gpu-01', host: '10.0.0.11', group: 'A100', owner: '张三', online: true },
  { name: 'cpu-02', host: '10.0.0.12', group: 'CPU', owner: null, online: false },
] as HostsResponse['hosts'];

function entries() {
  return searchEntries(
    navigationFor(identity),
    hosts,
    [{ id: 'settings', label: '打开客户端设置', hint: '服务器与客户端选项', icon: Settings2, run: () => undefined }],
  );
}

describe('global search index', () => {
  it('returns a single home destination for the wall and keeps the queue searchable', () => {
    expect(filterEntries(entries(), '监控大屏').map(entry => entry.screen)).toEqual(['home']);
    expect(filterEntries(entries(), '待办').map(entry => entry.screen)).toEqual(['queue']);
  });

  it('indexes the permitted pages, hosts and shell actions', () => {
    const ids = entries().map(entry => entry.id);
    expect(ids).toContain('page:hosts');
    expect(ids).toContain('host:gpu-01');
    expect(ids).toContain('action:settings');
  });

  it('matches page labels and host metadata without case sensitivity', () => {
    expect(filterEntries(entries(), '系统').map(entry => entry.id)).toContain('page:settings');
    expect(filterEntries(entries(), 'GPU-01').map(entry => entry.id)).toContain('host:gpu-01');
    expect(filterEntries(entries(), 'A100').map(entry => entry.id)).toContain('host:gpu-01');
  });

  it('keeps the full index for an empty query', () => {
    expect(filterEntries(entries(), '  ').length).toBe(entries().length);
  });
});
