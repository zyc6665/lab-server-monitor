import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AlertRow } from '../src/renderer/api-types';
import { AlertsView, IncidentHistory, incidentDuration } from '../src/renderer/views/AlertsView';
import * as polling from '../src/renderer/usePoll';

const source: AlertRow = {
  id: 9, title: '账号异常', message: null, status: 'active', severity: 'warning',
  created_at: '2026-12-01T00:00:00Z', host_name: 'alpha', category: 'account',
  assignee: null, ack_at: null, acknowledged_by: null, resolved_at: null, suppressed: false,
  suppressed_reason: null, escalated_at: null,
};
const incident = { ...source, source_count: 201, occurrence_count: 400, duration_seconds: 3600, notification_attempts: 1 };

afterEach(() => { vi.restoreAllMocks(); });

describe('alert incident UI', () => {
  it('shows the filtered total independently of visible rows and repeated triggers', () => {
    const request = vi.spyOn(polling, 'usePolled').mockReturnValue({ data: {
      counts: { total: 100, active: 75 }, alerts: [incident], pagination: { offset: 0, limit: 50, total: 75 },
    }, loading: false, error: null, reload: vi.fn() });
    const html = renderToStaticMarkup(createElement(AlertsView, {
      canManage: true, identity: { username: 'ops', role: 'admin', scope: 'all' }, onOpenHost: vi.fn(),
    }));
    expect(request).toHaveBeenCalledWith('/api/alerts?status=active&limit=50&offset=0', 15_000);
    expect(html).toContain('共 100 个告警事件');
    expect(html).toContain('1 / 2 页 · 共 75 条');
    expect(html).toContain('触发 400 次 · 持续 1 小时 0 分钟');
  });

  it('keeps grouped source records and notification attempts in separate histories', () => {
    const html = renderToStaticMarkup(createElement(IncidentHistory, {
      detail: { alert: incident, timeline: [], sources: [source], attempts: [
        { at: '2026-12-01T01:00:00Z', kind: 'retry', severity: null, channels: '' },
      ] }, sourceOffset: 200, attemptOffset: 0, onSources: vi.fn(), onAttempts: vi.fn(),
    }));
    expect(html).toContain('原始记录 · 201 条');
    expect(html).toContain('2 / 2 页');
    expect(html).toContain('通知尝试 · 1 次');
    expect(html).toContain('重试 · 无成功渠道');
    expect(incidentDuration(0)).toBe('0 秒');
    expect(incidentDuration(90000)).toBe('1 天 1 小时');
  });
});
