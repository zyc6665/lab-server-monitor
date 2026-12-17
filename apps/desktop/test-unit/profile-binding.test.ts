import { describe, expect, it } from 'vitest';
import { bindingHostOptions, unboundHostNames } from '../src/renderer/views/ProfileView';

const links = {
  server: [
    { host_name: 'gpu02', status: 'confirmed', disabled_at: null },
    { host_name: 'gpu03', status: 'auto', disabled_at: null },
    { host_name: 'gpu04', status: 'unmatched', disabled_at: null },
    { host_name: 'gpu05', status: 'confirmed', disabled_at: '2026-12-01T00:00:00Z' },
  ],
};

describe('account binding host checklist', () => {
  it('sorts configured hosts and marks only actively bound ones', () => {
    expect(bindingHostOptions(['gpu05', 'gpu01', 'gpu04', 'gpu02', 'gpu03', ' gpu01 '], links)).toEqual([
      { name: 'gpu01', bound: false },
      { name: 'gpu02', bound: true },
      { name: 'gpu03', bound: true },
      { name: 'gpu04', bound: false },
      { name: 'gpu05', bound: false },
    ]);
  });

  it('lists unbound hosts for the select-all action and tolerates an empty payload', () => {
    const options = bindingHostOptions(['gpu01', 'gpu02', 'gpu03'], links);
    expect(unboundHostNames(options)).toEqual(['gpu01']);
    expect(bindingHostOptions([], null)).toEqual([]);
    expect(bindingHostOptions(['gpu01'], { server: [] })).toEqual([{ name: 'gpu01', bound: false }]);
  });
});
