/**
 * Report subscriptions: extra recipients for scheduled/immediate reports.
 *
 * `smtp.to_addrs` remains the default recipient list. Subscriptions add
 * per-report recipients so, for example, the executive daily summary can go to
 * lab leadership without changing the technical report audience.
 */
import { nowIsoUtc } from './time';

type SqliteDatabase = import('better-sqlite3').Database;

export const REPORT_KINDS = ['daily', 'weekly', 'monthly', 'executive'] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];

export interface ReportSubscriptionRow {
  id: number;
  report_kind: ReportKind;
  member_id: number | null;
  email: string;
  enabled: boolean;
  display_name: string | null;
  created_at: string;
  updated_at: string;
}

export class ReportSubscriptionError extends Error {
  readonly code:
    | 'invalid_kind'
    | 'invalid_email'
    | 'member_not_found'
    | 'member_email_missing'
    | 'duplicate_subscription'
    | 'not_found';

  constructor(code: ReportSubscriptionError['code'], message: string) {
    super(message);
    this.name = 'ReportSubscriptionError';
    this.code = code;
  }
}

interface RawSubscriptionRow {
  id: number;
  report_kind: string;
  member_id: number | null;
  email: string;
  enabled: number;
  display_name: string | null;
  created_at: string;
  updated_at: string;
}

function isReportKind(value: unknown): value is ReportKind {
  return typeof value === 'string' && (REPORT_KINDS as readonly string[]).includes(value);
}

export function reportKind(value: unknown): ReportKind {
  if (!isReportKind(value)) {
    throw new ReportSubscriptionError('invalid_kind', '未知的报表类型');
  }
  return value;
}

function normalizeEmail(value: unknown): string {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (email === '' || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new ReportSubscriptionError('invalid_email', '邮箱地址格式不正确');
  }
  return email;
}

function decode(row: RawSubscriptionRow): ReportSubscriptionRow {
  return {
    id: row.id,
    report_kind: row.report_kind as ReportKind,
    member_id: row.member_id,
    email: row.email,
    enabled: row.enabled !== 0,
    display_name: row.display_name,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function listReportSubscriptions(
  db: SqliteDatabase,
  options: { kind?: ReportKind | null } = {},
): ReportSubscriptionRow[] {
  const where = options.kind ? 'WHERE s.report_kind = ?' : '';
  const params = options.kind ? [options.kind] : [];
  const rows = db
    .prepare(
      `SELECT s.*, m.display_name AS display_name
         FROM report_subscriptions s
         LEFT JOIN members m ON m.id = s.member_id
         ${where}
         ORDER BY s.report_kind, s.email`,
    )
    .all(...params) as RawSubscriptionRow[];
  return rows.map(decode);
}

export interface CreateReportSubscriptionInput {
  reportKind: unknown;
  memberId?: unknown;
  email?: unknown;
  enabled?: unknown;
}

export function createReportSubscription(
  db: SqliteDatabase,
  input: CreateReportSubscriptionInput,
): ReportSubscriptionRow {
  const kind = reportKind(input.reportKind);
  let memberId: number | null = null;
  let email = '';
  if (input.memberId !== undefined && input.memberId !== null && input.memberId !== '') {
    memberId = Number(input.memberId);
    if (!Number.isInteger(memberId) || memberId <= 0) {
      throw new ReportSubscriptionError('member_not_found', '成员不存在');
    }
    const member = db
      .prepare('SELECT email FROM members WHERE id = ?')
      .get(memberId) as { email: string | null } | undefined;
    if (!member) {
      throw new ReportSubscriptionError('member_not_found', '成员不存在');
    }
    if (member.email) {
      email = normalizeEmail(member.email);
    }
    if (input.email !== undefined && input.email !== null && String(input.email).trim() !== '') {
      email = normalizeEmail(input.email);
    } else if (!email) {
      throw new ReportSubscriptionError('member_email_missing', '该成员未填写邮箱');
    }
  } else {
    email = normalizeEmail(input.email);
  }

  const at = nowIsoUtc();
  try {
    const info = db
      .prepare(
        `INSERT INTO report_subscriptions
           (report_kind, member_id, email, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(kind, memberId, email, input.enabled === false ? 0 : 1, at, at);
    return listReportSubscriptions(db).find((row) => row.id === Number(info.lastInsertRowid)) as ReportSubscriptionRow;
  } catch (error) {
    if ((error as Error).message.includes('UNIQUE')) {
      throw new ReportSubscriptionError('duplicate_subscription', '该报表类型已订阅此邮箱');
    }
    throw error;
  }
}

export function setReportSubscriptionEnabled(
  db: SqliteDatabase,
  id: number,
  enabled: boolean,
): ReportSubscriptionRow {
  const info = db
    .prepare('UPDATE report_subscriptions SET enabled = ?, updated_at = ? WHERE id = ?')
    .run(enabled ? 1 : 0, nowIsoUtc(), id);
  if (info.changes === 0) {
    throw new ReportSubscriptionError('not_found', '订阅不存在');
  }
  return listReportSubscriptions(db).find((row) => row.id === id) as ReportSubscriptionRow;
}

export function deleteReportSubscription(db: SqliteDatabase, id: number): boolean {
  return db.prepare('DELETE FROM report_subscriptions WHERE id = ?').run(id).changes > 0;
}

/** Resolves the effective recipient list for a report kind. */
export function resolveReportRecipients(
  db: SqliteDatabase,
  kind: ReportKind,
  fallback: readonly string[],
): string[] {
  const out: string[] = [];
  const add = (value: string) => {
    const email = value.trim().toLowerCase();
    if (email !== '' && !out.includes(email)) {
      out.push(email);
    }
  };
  for (const email of fallback) add(email);
  for (const row of listReportSubscriptions(db, { kind })) {
    if (row.enabled) add(row.email);
  }
  return out;
}
