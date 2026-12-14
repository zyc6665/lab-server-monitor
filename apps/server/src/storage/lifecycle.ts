/**
 * Account lifecycle state for platform logins and server-account links.
 *
 * Expiry dates are stored as `YYYY-MM-DD` so comparisons do not depend on the
 * server's clock format. A link expires only when the background job runs; an
 * expired link is marked `ignored` and manual so reconciliation will not
 * silently re-enable it. Last-seen/dormant/orphaned checks are read-only.
 */
import { nowIsoUtc } from './time';

type SqliteDatabase = import('better-sqlite3').Database;

export type LifecycleStatus =
  | 'all'
  | 'orphaned'
  | 'expired'
  | 'expiring'
  | 'disabled'
  | 'dormant'
  | 'stale';

export interface LifecycleSummary {
  platform_expired: number;
  platform_expiring: number;
  account_expired: number;
  account_expiring: number;
  account_disabled: number;
  stale: number;
  dormant: number;
  orphaned: number;
}

export interface LifecycleAccount {
  host_name: string;
  username: string;
  member_id: number | null;
  display_name: string | null;
  status: string;
  expires_at: string | null;
  last_seen_at: string | null;
  disabled_at: string | null;
  disabled_reason: string | null;
  disabled_by: string | null;
}

const DAY_MS = 86_400_000;

/** Normalize an optional expiry field to `YYYY-MM-DD`; null/empty clears it. */
export function parseLifecycleDate(value: unknown, field = 'expires_at'): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ].*)?$/.exec(text);
  if (!match) throw new Error(`${field} must be a date in YYYY-MM-DD format`);
  const date = new Date(`${match[1]}-${match[2]}-${match[3]}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) throw new Error(`${field} is not a valid date`);
  return `${match[1]}-${match[2]}-${match[3]}`;
}

/** Calendar day in the lab's default timezone (Asia/Shanghai). */
export function todayIso(now: Date = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

function addDays(day: string, days: number): string {
  const value = new Date(`${day}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

function count(db: SqliteDatabase, sql: string, ...params: unknown[]): number {
  try {
    const row = db.prepare(sql).get(...params) as { c?: number } | undefined;
    return Number(row?.c ?? 0);
  } catch {
    return 0;
  }
}

/** Disable platform logins whose expiry date has arrived. */
export function expirePlatformAccounts(
  db: SqliteDatabase,
  options: { now?: Date } = {},
): number {
  const today = todayIso(options.now);
  try {
    const result = db.prepare(
      `UPDATE web_users SET disabled = 1, session_version = session_version + 1
        WHERE disabled = 0 AND expires_at IS NOT NULL AND date(expires_at) <= date(?)`,
    ).run(today);
    return result.changes;
  } catch {
    return 0;
  }
}

/** IDs of platform logins that `expirePlatformAccounts` is about to disable. */
export function listDuePlatformAccountIds(db: SqliteDatabase, options: { now?: Date } = {}): number[] {
  const today = todayIso(options.now);
  try {
    const rows = db.prepare(
      `SELECT id FROM web_users
        WHERE disabled = 0 AND expires_at IS NOT NULL AND date(expires_at) <= date(?)`,
    ).all(today) as Array<{ id: number }>;
    return rows.map((row) => Number(row.id));
  } catch {
    return [];
  }
}

/** IDs of server-account links that `expireServerAccounts` is about to disable. */
export function listDueServerAccountIds(db: SqliteDatabase, options: { now?: Date } = {}): number[] {
  const today = todayIso(options.now);
  try {
    const rows = db.prepare(
      `SELECT id FROM server_account_links
        WHERE expires_at IS NOT NULL AND date(expires_at) <= date(?)
          AND (disabled_reason IS NULL OR disabled_reason != 'expired')`,
    ).all(today) as Array<{ id: number }>;
    return rows.map((row) => Number(row.id));
  } catch {
    return [];
  }
}

/** Mark expired server accounts as ignored, preserving them for audit. */
export function expireServerAccounts(
  db: SqliteDatabase,
  options: { now?: Date } = {},
): number {
  const today = todayIso(options.now);
  const at = nowIsoUtc();
  try {
    const result = db.prepare(
      `UPDATE server_account_links
          SET status = 'ignored', manual = 1, disabled_at = ?,
              disabled_reason = 'expired', disabled_by = 'system', updated_at = ?
        WHERE expires_at IS NOT NULL AND date(expires_at) <= date(?)
          AND (disabled_reason IS NULL OR disabled_reason != 'expired')`,
    ).run(at, at, today);
    return result.changes;
  } catch {
    return 0;
  }
}

export function markAccountDisabled(
  db: SqliteDatabase,
  input: { hostName: string; username: string; actor?: string | null; reason?: string },
): void {
  const at = nowIsoUtc();
  db.prepare(
    `UPDATE server_account_links
        SET status = 'ignored', manual = 1, disabled_at = ?, disabled_reason = ?,
            disabled_by = ?, updated_at = ?
      WHERE host_name = ? AND username = ?`,
  ).run(at, input.reason?.trim() || 'manual', input.actor?.trim() || 'admin', at, input.hostName.trim(), input.username.trim());
}

export function markAccountEnabled(
  db: SqliteDatabase,
  input: { hostName: string; username: string },
): void {
  db.prepare(
    `UPDATE server_account_links
        SET status = CASE
              WHEN status = 'ignored' AND member_id IS NOT NULL THEN 'confirmed'
              WHEN status = 'ignored' THEN 'unmatched'
              ELSE status
            END,
            disabled_at = NULL, disabled_reason = NULL, disabled_by = NULL, updated_at = ?
      WHERE host_name = ? AND username = ?`,
  ).run(nowIsoUtc(), input.hostName.trim(), input.username.trim());
}

export interface LifecycleQuery {
  now?: Date;
  staleDays?: number;
  dormantDays?: number;
  expiringDays?: number;
}

function dayDiff(from: string, to: string): number {
  return Math.trunc((new Date(`${to}T00:00:00Z`).getTime() - new Date(`${from}T00:00:00Z`).getTime()) / DAY_MS);
}

function classify(account: LifecycleAccount, query: Required<Pick<LifecycleQuery, 'staleDays' | 'dormantDays' | 'expiringDays'>> & { today: string; nowIso: string }): LifecycleStatus[] {
  const result: LifecycleStatus[] = [];
  const expired = account.disabled_reason === 'expired'
    || (account.expires_at !== null && account.expires_at <= query.today);
  if (expired) result.push('expired');
  else if (account.expires_at !== null && dayDiff(query.today, account.expires_at) <= query.expiringDays) {
    result.push('expiring');
  }
  if (account.disabled_at !== null && account.disabled_reason !== 'expired') result.push('disabled');
  if (account.status === 'unmatched' || account.status === 'conflict'
      || (account.member_id === null && account.status !== 'ignored')) {
    result.push('orphaned');
  }
  if (account.last_seen_at !== null) {
    const staleCutoff = new Date(new Date(query.nowIso).getTime() - query.staleDays * DAY_MS).toISOString();
    const dormantCutoff = new Date(new Date(query.nowIso).getTime() - query.dormantDays * DAY_MS).toISOString();
    if (account.last_seen_at < staleCutoff) result.push('stale');
    if (account.last_seen_at < dormantCutoff) result.push('dormant');
  }
  return result;
}

export function listLifecycleAccounts(
  db: SqliteDatabase,
  options: LifecycleQuery & { status?: LifecycleStatus } = {},
): LifecycleAccount[] {
  const now = options.now ?? new Date();
  const today = todayIso(now);
  const query = {
    staleDays: Math.max(1, Math.trunc(options.staleDays ?? 90)),
    dormantDays: Math.max(1, Math.trunc(options.dormantDays ?? 180)),
    expiringDays: Math.max(1, Math.trunc(options.expiringDays ?? 30)),
    today,
    nowIso: nowIsoUtc(now),
  };
  let rows: LifecycleAccount[] = [];
  try {
    rows = (db.prepare(
      `SELECT l.host_name, l.username, l.member_id, m.display_name, l.status,
              l.expires_at, l.last_seen_at, l.disabled_at, l.disabled_reason, l.disabled_by
         FROM server_account_links l
         LEFT JOIN members m ON m.id = l.member_id
        ORDER BY l.host_name, l.username`,
    ).all() as Array<Record<string, unknown>>).map((row) => ({
      host_name: String(row.host_name ?? ''),
      username: String(row.username ?? ''),
      member_id: row.member_id == null ? null : Number(row.member_id),
      display_name: row.display_name == null ? null : String(row.display_name),
      status: String(row.status ?? 'unmatched'),
      expires_at: row.expires_at == null ? null : String(row.expires_at),
      last_seen_at: row.last_seen_at == null ? null : String(row.last_seen_at),
      disabled_at: row.disabled_at == null ? null : String(row.disabled_at),
      disabled_reason: row.disabled_reason == null ? null : String(row.disabled_reason),
      disabled_by: row.disabled_by == null ? null : String(row.disabled_by),
    }));
  } catch {
    return [];
  }
  const status = options.status ?? 'all';
  if (status === 'all') return rows;
  return rows.filter((row) => classify(row, query).includes(status));
}

export function accountLifecycleSummary(
  db: SqliteDatabase,
  options: LifecycleQuery = {},
): LifecycleSummary {
  const now = options.now ?? new Date();
  const today = todayIso(now);
  const horizon = addDays(today, Math.max(1, Math.trunc(options.expiringDays ?? 30)));
  const accounts = listLifecycleAccounts(db, { ...options, status: 'all' });
  const query = {
    staleDays: Math.max(1, Math.trunc(options.staleDays ?? 90)),
    dormantDays: Math.max(1, Math.trunc(options.dormantDays ?? 180)),
    expiringDays: Math.max(1, Math.trunc(options.expiringDays ?? 30)),
    today,
    nowIso: nowIsoUtc(now),
  };
  let accountExpired = 0;
  let accountExpiring = 0;
  let accountDisabled = 0;
  let stale = 0;
  let dormant = 0;
  let orphaned = 0;
  for (const account of accounts) {
    const tags = classify(account, query);
    if (tags.includes('expired')) accountExpired += 1;
    else if (tags.includes('expiring')) accountExpiring += 1;
    if (tags.includes('disabled')) accountDisabled += 1;
    if (tags.includes('stale')) stale += 1;
    if (tags.includes('dormant')) dormant += 1;
    if (tags.includes('orphaned')) orphaned += 1;
  }
  return {
    platform_expired: count(db,
      `SELECT COUNT(*) AS c FROM web_users
        WHERE expires_at IS NOT NULL AND date(expires_at) <= date(?)`, today),
    platform_expiring: count(db,
      `SELECT COUNT(*) AS c FROM web_users
        WHERE disabled = 0 AND expires_at IS NOT NULL
          AND date(expires_at) > date(?) AND date(expires_at) <= date(?)`, today, horizon),
    account_expired: accountExpired,
    account_expiring: accountExpiring,
    account_disabled: accountDisabled,
    stale,
    dormant,
    orphaned,
  };
}
