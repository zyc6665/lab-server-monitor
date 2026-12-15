/**
 * SLA escalation: scan open alerts whose severity-derived deadline has passed
 * and notify once per alert. Kept independent from `AlertEngine` so the
 * scheduler can run it on its own 60s cadence.
 */
type SqliteDatabase = import('better-sqlite3').Database;

import type { AlertRow } from '../storage/alerts';
import { listAlerts, markAlertEscalated, recordNotification } from '../storage/alerts';
import { recordDeliveryFailure } from '../storage/alert-delivery';
import type { AlertsConfig, NotifierProtocol } from './engine';
import type { AlertEvent } from './rules';

export interface EscalationOptions {
  now?: Date;
  /** Global fallback when the row has no stored `sla_due_at`. */
  criticalMinutes?: number;
  warningMinutes?: number;
  assignee?: string | null;
}

function minutesFor(row: AlertRow, opts: EscalationOptions): number {
  return row.severity === 'critical'
    ? Number(opts.criticalMinutes ?? 15)
    : Number(opts.warningMinutes ?? 60);
}

/** Deadline for a row: stored value, else `created_at + severity minutes`. */
export function escalationDueAt(row: AlertRow, opts: EscalationOptions = {}): Date | null {
  if (row.sla_due_at) {
    const stored = new Date(row.sla_due_at);
    return Number.isNaN(stored.getTime()) ? null : stored;
  }
  const created = new Date(row.created_at);
  const minutes = minutesFor(row, opts);
  if (Number.isNaN(created.getTime()) || !Number.isFinite(minutes) || minutes <= 0) {
    return null;
  }
  return new Date(created.getTime() + minutes * 60_000);
}

/** Alert rows that are due for escalation at `now`. */
export function listDueEscalations(
  db: SqliteDatabase,
  opts: EscalationOptions = {},
): AlertRow[] {
  const now = opts.now ?? new Date();
  return listAlerts(db, { status: 'active', limit: -1 }).filter((row) => {
    if (row.escalated_at || row.ack_at) return false;
    if (row.category === 'escalation') return false;
    const due = escalationDueAt(row, opts);
    return due !== null && due.getTime() <= now.getTime();
  });
}

/**
 * Escalates every due alert once: stamps `escalated_at` (and the configured
 * assignee), promotes the incident in place, and dispatches a critical
 * notification. Returns the number of alerts escalated.
 */
export async function runAlertEscalation(
  db: SqliteDatabase,
  config: AlertsConfig,
  notifier: NotifierProtocol,
  opts: EscalationOptions = {},
): Promise<number> {
  if (!config.enabled || config.escalation_enabled === false) {
    return 0;
  }
  const now = opts.now ?? new Date();
  const rows = listDueEscalations(db, {
    now,
    criticalMinutes: opts.criticalMinutes ?? Number(config.escalation_critical_minutes ?? 15),
    warningMinutes: opts.warningMinutes ?? Number(config.escalation_warning_minutes ?? 60),
  });
  const assignee =
    opts.assignee ?? (typeof config.escalation_assignee === 'string' ? config.escalation_assignee : '');
  let escalated = 0;

  for (const row of rows) {
    const event: AlertEvent = {
      host_name: row.host_name ?? '',
      category: 'escalation',
      severity: 'critical',
      title: `告警升级：${row.title ?? row.category ?? '未命名告警'}`,
      message: `告警 #${row.id} 超过 SLA 未确认。${row.message ?? ''}`.trim(),
      fingerprint: `escalation:${row.id}`,
      reasons: [],
    };
    if (!markAlertEscalated(db, row.id, { at: now, assignee: row.assignee || assignee || null })) continue;
    escalated += 1;
    let accepted: string[] = [];
    try {
      accepted = await notifier.dispatch(event, config, {
        onChannelFailure: (failure) => {
          recordDeliveryFailure(db, { ...failure, alertId: row.id }, { at: now });
        },
      });
    } catch {
      // One failed channel must not abort the remaining escalations.
    }
    recordNotification(db, row.id, 'escalation', accepted, event.severity, now);
  }
  return escalated;
}
