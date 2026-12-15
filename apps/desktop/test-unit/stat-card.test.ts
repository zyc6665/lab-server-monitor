import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { StatCard } from '../src/renderer/components';

describe('dashboard statistics', () => {
  const base = { label: '健康盘', value: '8' };

  it('exposes a named, bounded meter on read-only statistics', () => {
    const html = renderToStaticMarkup(createElement(StatCard, { ...base, percent: 120 }));
    expect(html).not.toContain('<button');
    expect(html).toContain('role="meter"');
    expect(html).toContain('aria-label="健康盘"');
    expect(html).toContain('aria-valuenow="100"');
  });

  it('distinguishes zero from an unknown reading', () => {
    for (const percent of [null, undefined, Number.NaN]) {
      expect(renderToStaticMarkup(createElement(StatCard, { ...base, percent }))).not.toContain('role="meter"');
    }
    expect(renderToStaticMarkup(createElement(StatCard, { ...base, percent: 0 }))).toContain('aria-valuenow="0"');
  });

  it('renders the selected host filter as a toggle button', () => {
    const html = renderToStaticMarkup(createElement(StatCard, {
      ...base, label: '在线', actionLabel: '仅看在线主机', selected: true, onClick: () => {},
    }));
    expect(html).toContain('<button');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('aria-label="仅看在线主机"');
  });
});
