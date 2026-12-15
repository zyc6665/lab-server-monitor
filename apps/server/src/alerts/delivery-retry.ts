/**
 * Automatic retry of notification channels that rejected an alert.
 *
 * The foreground alert engine records a delivery failure when a channel throws,
 * but it only retries the *whole* event while no channel accepted it. A partial
 * failure (email rejects, webhook accepts) would otherwise never be retried.
 * This module drains the `alert_delivery_retries` queue on a background task.
 *
 * Each due row is retried independently with `only: [channel]`, so a successful
 * webhook is never re-sent just because email failed.
 */
import type { Database as SqliteDatabase } from 'better-sqlite3';

import type { AlertEvent } from './rules';
import type { AlertsConfig, NotifierProtocol } from './engine';
import { getAlert, recordNotification } from '../storage/alerts';
import {
  clearDeliveryRetry,
  listDeliveryRetries,
  rescheduleDeliveryRetry,
  type DeliveryRetryRow,
} from '../storage/alert-delivery';

/** Dependencies for {@link runDeliveryRetries}. */
export interface RunDeliveryRetriesOptions {
  db: SqliteDatabase;
  config: AlertsConfig;
  notifier: NotifierProtocol;
  /** Explicit clock (tests); defaults to the wall clock. */
  now?: Date | string | null;
  /** Maximum rows drained in one pass (default 50, capped at 500). */
  limit?: number;
}

/** Summary of one drain pass. */
export interface DeliveryRetryResult {
  due: number;
  retried: number;
  succeeded: number;
  failed: number;
  /** Rows that exhausted their retry budget during this pass. */
  dead: number;
}

function eventFromAlert(alert: {
  host_name: string | null;
  category: string | null;
  severity: string | null;
  title: string | null;
  message: string | null;
  fingerprint: string | null;
}): AlertEvent {
  return {
    host_name: alert.host_name ?? '',
    category: alert.category ?? 'unknown',
    severity: alert.severity ?? 'warning',
    title: alert.title ?? 'Alert',
    message: alert.message ?? '',
    fingerprint: alert.fingerprint ?? '',
    reasons: [],
  };
}

function clampLimit(value: unknown): number {
  const requested = Number(value ?? 50);
  if (!Number.isFinite(requested)) return 50;
  return Math.min(Math.max(Math.trunc(requested), 1), 500);
}

/**
 * Drains due delivery retries once.
 *
 * A row is removed when its channel accepts the alert, or when the alert no
 * longer exists. A rejected/unavailable channel advances the exponential
 * backoff; after the storage-level maximum attempts the row becomes dead.
 */
export async function runDeliveryRetries(
  options: RunDeliveryRetriesOptions,
): Promise<DeliveryRetryResult> {
  const { db, config, notifier } = options;
  const now = options.now ?? null;
  const limit = clampLimit(options.limit);
  const due = listDeliveryRetries(db, { due: true, now, limit });

  let retried = 0;
  let succeeded = 0;
  let failed = 0;
  let dead = 0;

  for (const row of due) {
    const alert = getAlert(db, row.alertId);
    if (alert === null || alert.status !== 'active' || alert.id !== row.alertId) {
      // The alert is gone or has recovered; replaying it would be misleading.
      clearDeliveryRetry(db, row.alertId, row.channel);
      succeeded += 1;
      continue;
    }

    retried += 1;
    let failure: string | null = null;
    try {
      const accepted = await notifier.dispatch(eventFromAlert(alert), config, {
        only: [row.channel],
        onChannelFailure: (info) => {
          failure = info.error;
        },
      });
      if (accepted.includes(row.channel)) {
        recordNotification(db, row.alertId, 'retry', [row.channel], alert.severity, now ?? new Date());
        succeeded += 1;
        continue;
      }
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
    }

    recordNotification(db, row.alertId, 'retry', [], alert.severity, now ?? new Date());
    const next = rescheduleDeliveryRetry(
      db,
      {
        alertId: row.alertId,
        channel: row.channel,
        error: failure ?? 'channel did not accept the alert',
      },
      { at: now },
    );
    failed += 1;
    if (next.dead) dead += 1;
  }

  return { due: due.length, retried, succeeded, failed, dead };
}

/** Exposes the queue shape for callers that render admin diagnostics. */
export type { DeliveryRetryRow };
