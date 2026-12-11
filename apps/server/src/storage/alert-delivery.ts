/**
 * Alert delivery-failure records (P1 Track C, design §6 P1-3).
 *
 * The `alert_delivery_failures` table records one row each time a notification
 * channel throws while dispatching an alert. It backs the alerts page's
 * "delivery failure" indicator and the manual "resend failed channels" action;
 * the engine's own retry/cooldown semantics are unchanged (a channel that did
 * not accept keeps `notified_channels` empty and is retried next cycle).
 *
 * Rows keep the snake_case column names in SQLite but are exposed to callers in
 * camelCase (`alertId`) so route JSON stays idiomatic. Timestamps go through
 * {@link nowIsoUtc} (`YYYY-MM-DDTHH:MM:SS.ffffff+00:00`), which sorts
 * lexicographically in the same order as time.
 */
import { nowIsoUtc } from './time';

type SqliteDatabase = import('better-sqlite3').Database;

/** One delivery failure to persist. */
export interface DeliveryFailureInput {
  /** Persisted `alerts.id` the failure belongs to. */
  alertId: number;
  /** Channel name (`desktop` / `email` / `webhook`). */
  channel: string;
  /** Destination (address / URL) when the notifier knows it. */
  target?: string | null;
  /** Human-readable error message. */
  error: string;
}

/** Options for {@link recordDeliveryFailure}. */
export interface RecordDeliveryFailureOptions {
  /** Explicit `at` instant (tests / backfill); defaults to now. */
  at?: Date | string | null;
}

/** A stored failure row, camelCased for callers. */
export interface DeliveryFailureRow {
  id: number;
  alertId: number;
  channel: string;
  target: string | null;
  error: string;
  at: string;
}

/** Options for {@link listDeliveryFailures}. */
export interface ListDeliveryFailuresOptions {
  alertId?: number | null;
  limit?: number;
}

/** One automatic retry entry for an alert/channel pair. */
export interface DeliveryRetryRow {
  alertId: number;
  channel: string;
  attempts: number;
  nextAttemptAt: string;
  lastError: string;
  dead: boolean;
  createdAt: string;
  updatedAt: string;
}

/** Options for {@link listDeliveryRetries}. */
export interface ListDeliveryRetriesOptions {
  /** Only rows whose next attempt is due at `now` (default false). */
  due?: boolean;
  /** Include exhausted (dead) rows (default false). */
  includeDead?: boolean;
  /** Explicit clock instant (tests). */
  now?: Date | string | null;
  limit?: number;
}

/** Raw SQLite row shape (`alert_delivery_retries`). */
interface RawDeliveryRetryRow {
  alert_id: number;
  channel: string;
  attempts: number;
  next_attempt_at: string;
  last_error: string;
  dead: number;
  created_at: string;
  updated_at: string;
}

/** Retry timing: first retry after one minute, capped at one hour. */
export const DELIVERY_RETRY_BASE_SECONDS = 60;
export const DELIVERY_RETRY_MAX_SECONDS = 3600;
/** Give up after this many total attempts (initial failure counts as one). */
export const DELIVERY_RETRY_MAX_ATTEMPTS = 8;

/** Raw SQLite row shape (`alert_delivery_failures`). */
interface RawDeliveryFailureRow {
  id: number;
  alert_id: number;
  channel: string;
  target: string | null;
  error: string;
  at: string;
}

/** Default page size for {@link listDeliveryFailures}. */
const DEFAULT_LIMIT = 200;

/** Maps a raw row to the camelCase shape callers consume. */
function toRow(raw: RawDeliveryFailureRow): DeliveryFailureRow {
  return {
    id: raw.id,
    alertId: raw.alert_id,
    channel: raw.channel,
    target: raw.target,
    error: raw.error,
    at: raw.at,
  };
}

/** Renders an explicit `at` value as ISO-8601 UTC text. */
function toIsoUtc(value: Date | string): string {
  return value instanceof Date ? nowIsoUtc(value) : String(value);
}

function toRetryRow(raw: RawDeliveryRetryRow): DeliveryRetryRow {
  return {
    alertId: raw.alert_id,
    channel: raw.channel,
    attempts: raw.attempts,
    nextAttemptAt: raw.next_attempt_at,
    lastError: raw.last_error,
    dead: raw.dead !== 0,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
  };
}

function retryInstant(value: Date | string | null | undefined): Date {
  if (value === null || value === undefined) return new Date();
  const parsed = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error('alert delivery retry: invalid timestamp');
  }
  return parsed;
}

function retryDelaySeconds(attempts: number): number {
  const exponent = Math.max(0, attempts - 1);
  return Math.min(
    DELIVERY_RETRY_BASE_SECONDS * 2 ** Math.min(exponent, 16),
    DELIVERY_RETRY_MAX_SECONDS,
  );
}

/**
 * Enqueues or advances an automatic retry for one alert/channel pair.
 *
 * The first failure schedules a retry after one minute; later failures use
 * exponential backoff capped at one hour. After
 * {@link DELIVERY_RETRY_MAX_ATTEMPTS} the row becomes `dead` and is kept for
 * admin inspection instead of being silently dropped.
 */
export function scheduleDeliveryRetry(
  db: SqliteDatabase,
  input: DeliveryFailureInput,
  options: RecordDeliveryFailureOptions = {},
): DeliveryRetryRow {
  const alertId = Number(input.alertId);
  if (!Number.isInteger(alertId) || alertId <= 0) {
    throw new Error('scheduleDeliveryRetry: alertId must be a positive integer');
  }
  const channel = String(input.channel ?? '').trim();
  if (channel === '') {
    throw new Error('scheduleDeliveryRetry: channel is required');
  }
  const at = retryInstant(options.at);
  const atIso = nowIsoUtc(at);
  const existing = db
    .prepare(
      `SELECT attempts, created_at
         FROM alert_delivery_retries
        WHERE alert_id = ? AND channel = ?`,
    )
    .get(alertId, channel) as { attempts: number; created_at: string } | undefined;
  const attempts = Number(existing?.attempts ?? 0) + 1;
  const dead = attempts >= DELIVERY_RETRY_MAX_ATTEMPTS ? 1 : 0;
  const nextAttemptAt = nowIsoUtc(
    new Date(at.getTime() + retryDelaySeconds(attempts) * 1000),
  );
  const createdAt = existing?.created_at ?? atIso;
  const error = String(input.error ?? '');

  db.prepare(
    `INSERT INTO alert_delivery_retries
       (alert_id, channel, attempts, next_attempt_at, last_error, dead, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(alert_id, channel) DO UPDATE SET
       attempts = excluded.attempts,
       next_attempt_at = excluded.next_attempt_at,
       last_error = excluded.last_error,
       dead = excluded.dead,
       updated_at = excluded.updated_at`,
  ).run(alertId, channel, attempts, nextAttemptAt, error, dead, createdAt, atIso);

  return {
    alertId,
    channel,
    attempts,
    nextAttemptAt,
    lastError: error,
    dead: dead === 1,
    createdAt,
    updatedAt: atIso,
  };
}

/** Advances an existing retry after a failed background attempt. */
export function rescheduleDeliveryRetry(
  db: SqliteDatabase,
  input: DeliveryFailureInput,
  options: RecordDeliveryFailureOptions = {},
): DeliveryRetryRow {
  return scheduleDeliveryRetry(db, input, options);
}

/** Removes a retry once its channel accepts the alert. */
export function clearDeliveryRetry(
  db: SqliteDatabase,
  alertId: number,
  channel: string,
): number {
  const info = db
    .prepare('DELETE FROM alert_delivery_retries WHERE alert_id = ? AND channel = ?')
    .run(Number(alertId), String(channel));
  return Number(info.changes);
}

/** Lists retry entries ordered by their next attempt time. */
export function listDeliveryRetries(
  db: SqliteDatabase,
  options: ListDeliveryRetriesOptions = {},
): DeliveryRetryRow[] {
  const requested = Number(options.limit ?? DEFAULT_LIMIT);
  const limit = Number.isFinite(requested)
    ? Math.min(Math.max(Math.trunc(requested), 1), 2000)
    : DEFAULT_LIMIT;
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (options.includeDead !== true) {
    clauses.push('dead = 0');
  }
  if (options.due === true) {
    clauses.push('next_attempt_at <= ?');
    params.push(
      options.now === null || options.now === undefined
        ? nowIsoUtc()
        : toIsoUtc(options.now),
    );
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT alert_id, channel, attempts, next_attempt_at, last_error, dead,
              created_at, updated_at
         FROM alert_delivery_retries
         ${where}
        ORDER BY next_attempt_at ASC, alert_id ASC, channel ASC
        LIMIT ?`,
    )
    .all(...params, limit) as RawDeliveryRetryRow[];
  return rows.map(toRetryRow);
}

/** Deletes old retry rows (default 30 days), including dead entries. */
export function pruneDeliveryRetries(db: SqliteDatabase, days = 30): number {
  const span = Number(days);
  const effective = Number.isFinite(span) ? Math.max(0, Math.trunc(span)) : 30;
  const cutoff = nowIsoUtc(new Date(Date.now() - effective * 24 * 60 * 60 * 1000));
  const info = db
    .prepare('DELETE FROM alert_delivery_retries WHERE updated_at < ?')
    .run(cutoff);
  return Number(info.changes);
}

/**
 * Records one channel delivery failure.
 *
 * Returns the inserted row id. Throws only on a genuine DB failure (missing
 * table / constraint violation); callers that must never break a polling cycle
 * wrap this in a try/catch (the engine does).
 */
export function recordDeliveryFailure(
  db: SqliteDatabase,
  failure: DeliveryFailureInput,
  options: RecordDeliveryFailureOptions = {},
): number {
  const alertId = Number(failure.alertId);
  if (!Number.isInteger(alertId) || alertId <= 0) {
    throw new Error('recordDeliveryFailure: alertId must be a positive integer');
  }
  const channel = String(failure.channel ?? '').trim();
  if (channel === '') {
    throw new Error('recordDeliveryFailure: channel is required');
  }
  const at =
    options.at === null || options.at === undefined ? nowIsoUtc() : toIsoUtc(options.at);
  const target =
    failure.target === null || failure.target === undefined ? null : String(failure.target);

  const info = db
    .prepare(
      `INSERT INTO alert_delivery_failures (alert_id, channel, target, error, at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(alertId, channel, target, String(failure.error ?? ''), at);
  // Older/minimal schemas may not have the retry table yet; failure history
  // must still be written, so the queue is best-effort here.
  try {
    scheduleDeliveryRetry(db, failure, { at });
  } catch {
    /* retry queue unavailable */
  }
  return Number(info.lastInsertRowid);
}

/**
 * Lists delivery failures, newest first, optionally for one alert.
 *
 * `limit` defaults to 200 and is clamped to `[1, 2000]` so a hostile query
 * cannot ask for an unbounded scan.
 */
export function listDeliveryFailures(
  db: SqliteDatabase,
  options: ListDeliveryFailuresOptions = {},
): DeliveryFailureRow[] {
  const requested = Number(options.limit ?? DEFAULT_LIMIT);
  const limit = Number.isFinite(requested)
    ? Math.min(Math.max(Math.trunc(requested), 1), 2000)
    : DEFAULT_LIMIT;

  const alertId = options.alertId ?? null;
  const rows =
    alertId === null
      ? (db
          .prepare(
            `SELECT id, alert_id, channel, target, error, at
               FROM alert_delivery_failures
              ORDER BY at DESC, id DESC
              LIMIT ?`,
          )
          .all(limit) as RawDeliveryFailureRow[])
      : (db
          .prepare(
            `SELECT id, alert_id, channel, target, error, at
               FROM alert_delivery_failures
              WHERE alert_id = ?
              ORDER BY at DESC, id DESC
              LIMIT ?`,
          )
          .all(Number(alertId), limit) as RawDeliveryFailureRow[]);

  return rows.map(toRow);
}

/**
 * Deletes failures older than `days` (default 30) and returns the row count.
 *
 * `days <= 0` prunes everything (used by "clear all" tooling); callers that
 * pass a window always get the default `now`-relative cutoff.
 */
export function pruneDeliveryFailures(db: SqliteDatabase, days = 30): number {
  const span = Number(days);
  const effective = Number.isFinite(span) ? Math.max(0, Math.trunc(span)) : 30;
  const cutoff = nowIsoUtc(new Date(Date.now() - effective * 24 * 60 * 60 * 1000));
  const info = db
    .prepare('DELETE FROM alert_delivery_failures WHERE at < ?')
    .run(cutoff);
  return Number(info.changes);
}

/**
 * The latest failure per alert, keyed by `alertId`.
 *
 * The alerts page fetches all failures once and decorates every row; collapsing
 * to the newest row per alert keeps that payload small. Ordering matches
 * {@link listDeliveryFailures}, so the first row seen per alert wins.
 */
export function latestFailuresByAlert(db: SqliteDatabase): Map<number, DeliveryFailureRow> {
  const rows = db
    .prepare(
      `SELECT id, alert_id, channel, target, error, at
         FROM alert_delivery_failures
        ORDER BY at DESC, id DESC`,
    )
    .all() as RawDeliveryFailureRow[];

  const latest = new Map<number, DeliveryFailureRow>();
  for (const raw of rows) {
    const key = raw.alert_id;
    if (!latest.has(key)) {
      latest.set(key, toRow(raw));
    }
  }
  return latest;
}
