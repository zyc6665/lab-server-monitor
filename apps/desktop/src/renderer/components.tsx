/** Small presentational pieces shared by the home screens. */
import type { ReactNode } from 'react';
import { AlertTriangle, Inbox } from 'lucide-react';
import { Mark } from './Brand';
import { bridge } from './bridge';

/** Custom title bar: drag region plus working window controls. */
export function TitleBar(props: { serverUrl: string; children?: ReactNode }): React.JSX.Element {
  const api = bridge();
  return (
    <header className="titlebar">
      <div className="ll-brand" title={props.serverUrl}><Mark mini />LiaoLab</div>
      <div className="titlebar-actions">{props.children}</div>
      <div className="window-controls no-drag">
        <button type="button" className="window-control" aria-label="最小化" title="最小化"
          onClick={() => void api.windowAction('minimize')}>
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M2.5 6h7" /></svg>
        </button>
        <button type="button" className="window-control" aria-label="最大化" title="最大化"
          onClick={() => void api.windowAction('maximize')}>
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5"><rect x="2.5" y="2.5" width="7" height="7" rx="1" /></svg>
        </button>
        <button type="button" className="window-control window-control-close" aria-label="关闭" title="关闭"
          onClick={() => void api.windowAction('close')}>
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"><path d="M3 3l6 6M9 3l-6 6" /></svg>
        </button>
      </div>
    </header>
  );
}

/** A titled content card. */
export function Card(props: {
  title: string;
  hint?: string;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}): React.JSX.Element {
  return (
    <section className={`card${props.className ? ` ${props.className}` : ''}`}>
      <div className="card-head">
        <h2>{props.title}</h2>
        {props.hint ? <span className="card-hint">{props.hint}</span> : null}
        {props.action ? <div className="card-action">{props.action}</div> : null}
      </div>
      {props.children}
    </section>
  );
}

/** One headline number with a caption and optional footnote. */
export function StatCard(props: {
  label: string;
  value: string;
  foot?: string;
  tone?: 'default' | 'ok' | 'warn' | 'danger';
  percent?: number | null;
  selected?: boolean;
  actionLabel?: string;
  onClick?: () => void;
}): React.JSX.Element {
  const className = `stat-card stat-${props.tone ?? 'default'}`;
  const percent = typeof props.percent === 'number' && Number.isFinite(props.percent)
    ? Math.max(0, Math.min(100, props.percent)) : null;
  const content = (
    <>
      <span className="stat-label">{props.label}</span>
      <strong className="stat-value">{props.value}</strong>
      {props.foot ? <span className="stat-foot">{props.foot}</span> : null}
      {percent !== null && (
        <span className="stat-dial" role="meter" aria-label={props.label} aria-valuenow={percent}
          aria-valuemin={0} aria-valuemax={100} title={`${percent.toFixed(1)}%`}>
          <svg viewBox="0 0 40 40" fill="none" strokeWidth="4" aria-hidden="true">
            <circle cx="20" cy="20" r="17" stroke="var(--border)" />
            <circle cx="20" cy="20" r="17" stroke="currentColor" pathLength="100" strokeDasharray={`${percent} 100`} />
            <circle cx="20" cy="20" r="11" stroke="currentColor" pathLength="100" strokeWidth="2" strokeDasharray="1 4" />
          </svg>
        </span>
      )}
    </>
  );
  if (!props.onClick) return <div className={className}>{content}</div>;
  return (
    <button type="button" className={className} aria-pressed={props.selected} aria-label={props.actionLabel} onClick={props.onClick}>
      {content}
    </button>
  );
}

/** A compact status pill. */
export function Pill(props: { text: string; tone?: 'ok' | 'warn' | 'danger' | 'muted' }): React.JSX.Element {
  return <span className={`pill pill-${props.tone ?? 'muted'}`}>{props.text}</span>;
}

/** A thin percentage bar used in host rows. */
export function Meter(props: { value: number | null; label?: string }): React.JSX.Element {
  const value = props.value;
  const width = Number.isFinite(value) ? Math.max(0, Math.min(100, Number(value))) : 0;
  const tone = !Number.isFinite(value) ? 'muted' : width >= 90 ? 'danger' : width >= 75 ? 'warn' : 'ok';
  return (
    <div className="meter" title={props.label}>
      <div className={`meter-fill meter-${tone}`} style={{ width: `${width}%` }} />
      <span className="meter-text">{Number.isFinite(value) ? `${width.toFixed(0)}%` : '—'}</span>
    </div>
  );
}

/** Placeholder row spanning the table width. */
export function EmptyRow(props: { colSpan: number; text: string }): React.JSX.Element {
  return (
    <tr>
      <td className="empty" colSpan={props.colSpan}>
        <span className="ll-empty-state"><Inbox size={18} strokeWidth={1.7} /><span>{props.text}</span></span>
      </td>
    </tr>
  );
}

/** Inline error banner with a retry button. */
export function ErrorBanner(props: { message: string; onRetry?: () => void }): React.JSX.Element {
  return (
    <div className="error-banner" role="alert">
      <AlertTriangle className="ll-error-icon" size={17} strokeWidth={2} aria-hidden="true" />
      <span className="ll-error-text">{props.message}</span>
      {props.onRetry ? (
        <button type="button" className="btn-secondary" onClick={props.onRetry}>重试</button>
      ) : null}
    </div>
  );
}

/** Skeleton shown while the first payload loads. */
export function Loading(props: { text?: string; rows?: number }): React.JSX.Element {
  const rows = Math.max(1, props.rows ?? 4);
  return (
    <div className="ll-loading-block" role="status" aria-live="polite" aria-label={props.text ?? '正在加载'}>
      <span className="sr-only">{props.text ?? '正在加载…'}</span>
      <div className="ll-skeleton-title" />
      {Array.from({ length: rows }).map((_, index) => (
        <div className="ll-skeleton-row" key={index} style={{ animationDelay: `${index * 70}ms` }}>
          <span /><span /><span />
        </div>
      ))}
    </div>
  );
}
