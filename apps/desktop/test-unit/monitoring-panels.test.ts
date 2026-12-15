import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { ScanProgress, HourStrip } from '../src/renderer/views/MonitoringProgress';
import { Reservations } from '../src/renderer/views/Reservations';

it('marks partial coverage even when every sample was valid', () => {
  const html = renderToStaticMarkup(createElement(HourStrip, { end: Date.now(), host: 'gpu',
    report: { hours: 1, valid: 1800, expected: 1800, timeline: [100, ...Array(23).fill(null)],
      coverage: [50, ...Array(23).fill(null)] } }));
  expect(html).toContain('覆盖率 50.00%');
  expect(html).toContain('有效率 100.00%');
  expect(html).toContain('data-level="poor"');
});

it('renders each concurrent host and separates unknown hours from measured failures', () => {
  const html = renderToStaticMarkup(createElement(ScanProgress, { status: { running: true, hosts_total: 2,
    active_hosts: [{ current_host: 'node-1', current_account: 'alice', next_account: 'bob', accounts_done: 3, accounts_total: 9 },
      { current_host: 'node-2', current_account: 'charlie', accounts_done: 0, accounts_total: 7 }] } }));
  for (const text of ['node-1', 'alice', 'bob', 'node-2', 'charlie', '3/9']) expect(html).toContain(text);
  const strip = renderToStaticMarkup(createElement(HourStrip, { end: Date.now(), host: 'node-1',
    report: { hours: 2, expected: 10, valid: 5, timeline: [0, 100, ...Array(22).fill(null)] } }));
  expect(strip).toContain('2/24');
  expect(strip.match(/data-level="missing"/g)).toHaveLength(22);
  expect(strip).toContain('data-level="poor"');
  expect(strip).toContain('data-level="good"');
});

it('shows queue position and personal quota without presenting it as a hardware allocation', () => {
  const data = { quota: 1, items: [{ id: 5, host: 'node-1', gpu_index: 2, uuid: 'a', starts_at: Date.now(),
    ends_at: Date.now() + 60000, status: 'queued' as const, ahead: 2 }] };
  const html = renderToStaticMarkup(createElement(Reservations, { data, reload: () => {}, cards: [] }));
  expect(html).toContain('前方 2 条');
  expect(html).toContain('已用 1/1');
  expect(html).toContain('不锁卡');
  expect(html).not.toContain('修改上限');
});
