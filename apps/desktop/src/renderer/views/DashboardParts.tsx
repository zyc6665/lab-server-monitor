/** Shared presentational pieces for the role dashboards (scoped ll-dash* classes). */
import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { CheckCircle2, ChevronRight } from 'lucide-react';

export type DashTone = 'accent' | 'ok' | 'warn' | 'danger' | 'muted';

/** A single headline stat. Renders as a button when clickable (drill-down). */
export function DashStat(props: {
  icon: LucideIcon;
  label: string;
  value: string;
  unit?: string;
  foot?: string;
  tone?: DashTone;
  onClick?: () => void;
}): React.JSX.Element {
  const Icon = props.icon;
  const tone = props.tone ?? 'accent';
  const body = (
    <>
      <span className="ll-dash-stat-label">
        <Icon size={15} strokeWidth={1.9} />
        {props.label}
      </span>
      <span className="ll-dash-stat-value">
        {props.value}
        {props.unit ? <span className="unit">{props.unit}</span> : null}
      </span>
      {props.foot ? <span className="ll-dash-stat-foot">{props.foot}</span> : null}
    </>
  );
  if (props.onClick) {
    return (
      <button type="button" className={`ll-dash-stat tone-${tone}`} onClick={props.onClick}>
        {body}
      </button>
    );
  }
  return <div className={`ll-dash-stat tone-${tone}`}>{body}</div>;
}

/** A section with a title, optional hint and right-aligned action. */
export function DashSection(props: {
  title: string;
  hint?: string;
  action?: ReactNode;
  children: ReactNode;
}): React.JSX.Element {
  return (
    <section className="ll-dash-section">
      <div className="ll-dash-section-head">
        <h2>{props.title}</h2>
        {props.hint ? <span className="ll-dash-section-hint">{props.hint}</span> : null}
        {props.action ? <div className="ll-dash-section-action">{props.action}</div> : null}
      </div>
      {props.children}
    </section>
  );
}

/** Solid rounded surface that holds a list of rows. */
export function DashPanel(props: { children: ReactNode }): React.JSX.Element {
  return <div className="ll-dash-panel">{props.children}</div>;
}

/** One list row: icon square + title/subtitle + meta + optional trailing control. */
export function DashRow(props: {
  icon?: LucideIcon;
  tone?: DashTone;
  title: ReactNode;
  subtitle?: ReactNode;
  subtitleError?: boolean;
  meta?: ReactNode;
  trailing?: ReactNode;
  onClick?: () => void;
  arrow?: boolean;
}): React.JSX.Element {
  const Icon = props.icon;
  const tone = props.tone ?? 'accent';
  const showArrow = Boolean(props.onClick) && props.arrow !== false;
  const body = (
    <>
      {Icon ? (
        <span className={`ll-dash-ico tone-${tone}`}>
          <Icon size={17} strokeWidth={1.9} />
        </span>
      ) : null}
      <span className="ll-dash-row-text">
        <strong>{props.title}</strong>
        {props.subtitle ? (
          <small className={props.subtitleError ? 'is-error' : undefined}>{props.subtitle}</small>
        ) : null}
      </span>
      {props.meta ? <span className="ll-dash-row-meta">{props.meta}</span> : null}
      {showArrow ? <ChevronRight className="ll-dash-chev" size={15} /> : null}
    </>
  );

  if (props.trailing) {
    return (
      <div className={`ll-dash-row${props.onClick ? '' : ' is-static'}`}>
        {props.onClick ? (
          <button type="button" className="ll-dash-row-main" onClick={props.onClick}>
            {body}
          </button>
        ) : (
          <div className="ll-dash-row-main">{body}</div>
        )}
        <div className="ll-dash-row-trail">{props.trailing}</div>
      </div>
    );
  }
  if (props.onClick) {
    return (
      <button type="button" className="ll-dash-row" onClick={props.onClick}>
        {body}
      </button>
    );
  }
  return <div className="ll-dash-row is-static">{body}</div>;
}

/** Compact inline meter for host rows (label + bar + percent). */
export function MiniMeter(props: { label: string; value: number | null }): React.JSX.Element {
  const raw = typeof props.value === 'number' && Number.isFinite(props.value) ? props.value : null;
  const pct = raw === null ? null : Math.max(0, Math.min(100, raw));
  const tone: DashTone = pct === null ? 'muted' : pct >= 90 ? 'danger' : pct >= 75 ? 'warn' : 'ok';
  return (
    <span className="ll-dash-mini" title={`${props.label} ${pct === null ? '—' : `${pct.toFixed(0)}%`}`}>
      <span className="ll-dash-mini-label">{props.label}</span>
      <span className="ll-dash-mini-track">
        <span className={`ll-dash-mini-fill tone-${tone}`} style={{ width: `${pct ?? 0}%` }} />
      </span>
      <span className="ll-dash-mini-val">{pct === null ? '—' : `${pct.toFixed(0)}%`}</span>
    </span>
  );
}

/** Friendly empty state row inside a panel. */
export function DashEmpty(props: {
  text: string;
  tone?: DashTone;
  icon?: LucideIcon;
}): React.JSX.Element {
  const Icon = props.icon ?? CheckCircle2;
  const tone = props.tone ?? 'ok';
  return (
    <div className="ll-dash-row is-static ll-dash-empty">
      <span className={`ll-dash-ico tone-${tone}`}>
        <Icon size={17} strokeWidth={1.9} />
      </span>
      <span className="ll-dash-row-text">
        <strong className="ll-dash-empty-text">{props.text}</strong>
      </span>
    </div>
  );
}

/** Small count/status badge used in row meta. */
export function DashBadge(props: { text: string; tone?: DashTone }): React.JSX.Element {
  return <span className={`ll-dash-badge tone-${props.tone ?? 'muted'}`}>{props.text}</span>;
}
