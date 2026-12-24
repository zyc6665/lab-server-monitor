/** Read-only audit log with actor/action/time filters and paging. */
import { useEffect, useState } from 'react';
import { Card, EmptyRow, ErrorBanner, Loading, Pill } from '../components';
import { fetchJson, formatTime } from '../bridge';

interface AuditEntry {
  id: number;
  actor?: string | null;
  action: string;
  target?: string | null;
  ip?: string | null;
  at?: string | null;
  result?: string | null;
}

interface AuditPayload {
  entries: AuditEntry[];
  total: number;
  limit: number;
  offset: number;
}

const PAGE_SIZE = 50;

/** Converts a `datetime-local` value to an ISO timestamp (empty when invalid). */
export function auditIso(value: string): string {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

/** Builds the `/api/system/audit` query for the current filters. */
export function auditPath(filters: { actor: string; action: string; from: string; to: string; offset: number }): string {
  const params = new URLSearchParams();
  if (filters.actor.trim()) params.set('actor', filters.actor.trim());
  if (filters.action.trim()) params.set('action', filters.action.trim());
  const from = auditIso(filters.from);
  const to = auditIso(filters.to);
  if (from) params.set('from', from);
  if (to) params.set('to', to);
  params.set('limit', String(PAGE_SIZE));
  params.set('offset', String(filters.offset));
  return `/api/system/audit?${params.toString()}`;
}

export function AuditView(): React.JSX.Element {
  const [actor, setActor] = useState('');
  const [action, setAction] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [offset, setOffset] = useState(0);
  const [applied, setApplied] = useState(0);
  const [path, setPath] = useState(auditPath({ actor: '', action: '', from: '', to: '', offset: 0 }));
  const [data, setData] = useState<AuditPayload | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    fetchJson<AuditPayload>(path)
      .then((payload) => {
        if (!cancelled) setData(payload);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : '审计日志加载失败');
      });
    return () => {
      cancelled = true;
    };
  }, [path]);

  function search(): void {
    setOffset(0);
    setApplied(0);
    setPath(auditPath({ actor, action, from, to, offset: 0 }));
  }

  function reset(): void {
    setActor('');
    setAction('');
    setFrom('');
    setTo('');
    setOffset(0);
    setApplied(0);
    setPath(auditPath({ actor: '', action: '', from: '', to: '', offset: 0 }));
  }

  function quickAction(nextAction: string): void {
    setAction(nextAction);
    setOffset(0);
    setApplied(0);
    setPath(auditPath({ actor, action: nextAction, from, to, offset: 0 }));
  }

  const entries = data?.entries ?? [];
  const total = data?.total ?? 0;
  const first = total === 0 ? 0 : offset + 1;
  const last = offset + entries.length;

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>审计日志</h1>
          <p className="page-sub">查看管理操作记录（只读，保留 180 天）。</p>
        </div>
      </header>

      <Card title="筛选" hint={`共 ${total} 条`}>
        <div className="audit-quick-bar">
          <span className="mcp-caps-label">快捷筛选</span>
          <button
            type="button"
            className={`mcp-filter-chip${action === '' ? ' is-active' : ''}`}
            onClick={() => quickAction('')}
          >
            全部记录
          </button>
          <button
            type="button"
            className={`mcp-filter-chip${action === 'mcp:*' ? ' is-active' : ''}`}
            onClick={() => quickAction('mcp:*')}
          >
            仅看 MCP 调用
          </button>
          <button
            type="button"
            className={`mcp-filter-chip${action === 'POST /api/access/tokens' ? ' is-active' : ''}`}
            onClick={() => quickAction('POST /api/access/tokens')}
          >
            管理员建令牌
          </button>
          <button
            type="button"
            className={`mcp-filter-chip${action === 'POST /api/my/tokens' ? ' is-active' : ''}`}
            onClick={() => quickAction('POST /api/my/tokens')}
          >
            个人建令牌
          </button>
        </div>
        <div className="filter-fields audit-filters">
          <label className="field">
            <span>操作者</span>
            <input className="text-input" value={actor} placeholder="例如 admin 或 token:alice"
              onChange={(event) => setActor(event.target.value)} />
          </label>
          <label className="field">
            <span>动作（支持前缀 *）</span>
            <input className="text-input" value={action} placeholder="例如 mcp:* 或 POST /api/settings"
              onChange={(event) => setAction(event.target.value)} />
          </label>
          <label className="field">
            <span>开始时间</span>
            <input className="text-input" type="datetime-local" value={from}
              onChange={(event) => setFrom(event.target.value)} />
          </label>
          <label className="field">
            <span>结束时间</span>
            <input className="text-input" type="datetime-local" value={to}
              onChange={(event) => setTo(event.target.value)} />
          </label>
          <div className="field-actions">
            <button type="button" className="btn-primary" onClick={search}>查询</button>
            <button type="button" className="btn-secondary" onClick={reset}>重置</button>
          </div>
        </div>
      </Card>

      <Card
        title="操作记录"
        hint={first ? `显示 ${first}–${last}` : ''}
        action={
          <div className="pager">
            <button type="button" className="btn-secondary" disabled={offset <= 0}
              onClick={() => { const next = Math.max(0, offset - PAGE_SIZE); setOffset(next); setApplied(next); setPath(auditPath({ actor, action, from, to, offset: next })); }}>
              上一页
            </button>
            <button type="button" className="btn-secondary" disabled={offset + entries.length >= total}
              onClick={() => { const next = offset + PAGE_SIZE; setOffset(next); setApplied(next); setPath(auditPath({ actor, action, from, to, offset: next })); }}>
              下一页
            </button>
          </div>
        }
      >
        {error ? <ErrorBanner message={error} /> : null}
        {!data && !error ? <Loading text="正在加载审计日志…" /> : null}
        {data ? (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr><th>时间</th><th>操作者</th><th>动作</th><th>目标</th><th>IP</th><th>结果</th></tr>
              </thead>
              <tbody>
                {entries.length === 0 ? (
                  <EmptyRow colSpan={6} text="没有符合条件的审计记录，试试放宽筛选条件或清空时间范围。" />
                ) : null}
                {entries.map((entry) => (
                  <tr key={entry.id}>
                    <td className="mono small" title={entry.at ?? ''}>{formatTime(entry.at)}</td>
                    <td>{entry.actor ?? '—'}</td>
                    <td className="mono small">
                      {entry.action.startsWith('mcp:') ? <Pill text="MCP" tone="ok" /> : null}{' '}
                      {entry.action}
                    </td>
                    <td className="mono small">{entry.target ?? '—'}</td>
                    <td className="mono small">{entry.ip ?? '—'}</td>
                    <td>
                      {entry.result === 'ok' ? <Pill text="成功" tone="ok" /> : <span className={entry.result?.startsWith('error') ? 'audit-error' : undefined}>{entry.result ?? '—'}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
        <p className="muted small pager-note">第 {Math.floor(applied / PAGE_SIZE) + 1} 页</p>
      </Card>
    </div>
  );
}
