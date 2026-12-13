/** Small presentational pieces shared by the home screens. */
import type { ReactNode } from 'react';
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
  tone?: 'default' | 'warn' | 'danger';
  onClick?: () => void;
}): React.JSX.Element {
  const tone = props.tone ?? 'default';
  return (
    <button type="button" className={`stat-card stat-${tone}`} onClick={props.onClick} disabled={!props.onClick}>
      <span className="stat-label">{props.label}</span>
      <strong className="stat-value">{props.value}</strong>
      {props.foot ? <span className="stat-foot">{props.foot}</span> : null}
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
      <td className="empty" colSpan={props.colSpan}>{props.text}</td>
    </tr>
  );
}

/** Inline error banner with a retry button. */
export function ErrorBanner(props: { message: string; onRetry?: () => void }): React.JSX.Element {
  return (
    <div className="error-banner" role="alert">
      <span>{props.message}</span>
      {props.onRetry ? (
        <button type="button" className="btn-secondary" onClick={props.onRetry}>重试</button>
      ) : null}
    </div>
  );
}

/** Skeleton shown while the first payload loads. */
export function Loading(props: { text?: string }): React.JSX.Element {
  return <div className="loading">{props.text ?? '正在加载…'}</div>;
}
