/**
 * Account expiry notices.
 *
 * The lifecycle job only disables accounts once their date arrives, which left
 * both members and admins guessing why a login stopped working. This module
 * sends two kinds of email, at most once per account per day:
 *
 *   - `expiring` — a digest to each member (and one admin summary) listing the
 *     platform logins / server accounts that expire within `noticeDays`.
 *   - `expired`  — sent right after the lifecycle job disables an account, so
 *     the member learns in the same run instead of on a failed login.
 *
 * Delivery is de-duplicated through `account_notice_log`, so a 10-minute
 * retry or a restart cannot spam the same addresses.
 */
import type { SmtpConfig } from './mailer';
import { buildMessage } from './mailer';
import { todayIso } from '../storage/lifecycle';
import { nowIsoUtc } from '../storage/time';

type SqliteDatabase = import('better-sqlite3').Database;

export type SendMail = (
  smtp: SmtpConfig,
  message: { subject: string; from: string; to: string; text: string; html: string },
) => Promise<unknown> | unknown;

export interface ExpiringAccount {
  kind: 'platform' | 'server';
  host_name: string | null;
  username: string;
  display_name: string | null;
  email: string | null;
  member_id: number | null;
  expires_at: string;
}

export interface NoticeRunOptions {
  now?: Date;
  noticeDays?: number;
  /** Resolves SMTP config from settings + stored secret; null disables sending. */
  resolveSmtp: () => SmtpConfig | null;
  send: SendMail;
  /** IDs disabled by the lifecycle pass that just ran (for `expired` mail). */
  expiredPlatformIds?: number[];
  expiredServerIds?: number[];
}

function addDays(day: string, days: number): string {
  const value = new Date(`${day}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

export function listExpiringAccounts(db: SqliteDatabase, options: { now?: Date; noticeDays?: number } = {}): ExpiringAccount[] {
  const today = todayIso(options.now);
  const horizon = addDays(today, Math.max(1, Math.trunc(options.noticeDays ?? 7)));
  const out: ExpiringAccount[] = [];
  try {
    const platform = db.prepare(
      `SELECT w.id, w.username, w.expires_at, w.member_id, m.display_name, m.email
         FROM web_users w LEFT JOIN members m ON m.id = w.member_id
        WHERE w.disabled = 0 AND w.expires_at IS NOT NULL
          AND date(w.expires_at) > date(?) AND date(w.expires_at) <= date(?)`,
    ).all(today, horizon) as Array<Record<string, unknown>>;
    for (const row of platform) {
      out.push({
        kind: 'platform',
        host_name: null,
        username: String(row['username']),
        display_name: row['display_name'] == null ? null : String(row['display_name']),
        email: row['email'] == null ? '' : String(row['email']),
        member_id: row['member_id'] == null ? null : Number(row['member_id']),
        expires_at: String(row['expires_at']),
      });
    }
    const server = db.prepare(
      `SELECT l.id, l.host_name, l.username, l.expires_at, l.member_id, m.display_name, m.email
         FROM server_account_links l LEFT JOIN members m ON m.id = l.member_id
        WHERE l.expires_at IS NOT NULL
          AND (l.disabled_reason IS NULL OR l.disabled_reason != 'expired')
          AND date(l.expires_at) > date(?) AND date(l.expires_at) <= date(?)`,
    ).all(today, horizon) as Array<Record<string, unknown>>;
    for (const row of server) {
      out.push({
        kind: 'server',
        host_name: String(row['host_name']),
        username: String(row['username']),
        display_name: row['display_name'] == null ? null : String(row['display_name']),
        email: row['email'] == null ? '' : String(row['email']),
        member_id: row['member_id'] == null ? null : Number(row['member_id']),
        expires_at: String(row['expires_at']),
      });
    }
  } catch {
    return [];
  }
  return out;
}

/** Accounts just disabled by the lifecycle pass, for the `expired` digest. */
export function listExpiredByIds(
  db: SqliteDatabase,
  ids: { platform: number[]; server: number[] },
): ExpiringAccount[] {
  const out: ExpiringAccount[] = [];
  const placeholders = (count: number): string => new Array(count).fill('?').join(',');
  try {
    if (ids.platform.length > 0) {
      const rows = db.prepare(
        `SELECT w.id, w.username, w.expires_at, w.member_id, m.display_name, m.email
           FROM web_users w LEFT JOIN members m ON m.id = w.member_id
          WHERE w.id IN (${placeholders(ids.platform.length)})`,
      ).all(...ids.platform) as Array<Record<string, unknown>>;
      for (const row of rows) {
        out.push({
          kind: 'platform',
          host_name: null,
          username: String(row['username']),
          display_name: row['display_name'] == null ? null : String(row['display_name']),
          email: row['email'] == null ? '' : String(row['email']),
          member_id: row['member_id'] == null ? null : Number(row['member_id']),
          expires_at: String(row['expires_at'] ?? ''),
        });
      }
    }
    if (ids.server.length > 0) {
      const rows = db.prepare(
        `SELECT l.id, l.host_name, l.username, l.expires_at, l.member_id, m.display_name, m.email
           FROM server_account_links l LEFT JOIN members m ON m.id = l.member_id
          WHERE l.id IN (${placeholders(ids.server.length)})`,
      ).all(...ids.server) as Array<Record<string, unknown>>;
      for (const row of rows) {
        out.push({
          kind: 'server',
          host_name: String(row['host_name']),
          username: String(row['username']),
          display_name: row['display_name'] == null ? null : String(row['display_name']),
          email: row['email'] == null ? '' : String(row['email']),
          member_id: row['member_id'] == null ? null : Number(row['member_id']),
          expires_at: String(row['expires_at'] ?? ''),
        });
      }
    }
  } catch {
    return out;
  }
  return out;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[char] as string));
}

function accountLine(account: ExpiringAccount): string {
  const where = account.kind === 'platform' ? '平台登录' : `${account.host_name}`;
  return `${where} · ${account.username} · 到期 ${account.expires_at}`;
}

export function buildMemberNotice(
  displayName: string,
  accounts: ExpiringAccount[],
  kind: 'expiring' | 'expired',
): { subject: string; text: string; html: string } {
  const who = displayName || '同学';
  const subject = kind === 'expiring'
    ? `[LiaoLab] ${who}，你有 ${accounts.length} 个账号即将到期`
    : `[LiaoLab] ${who}，你的 ${accounts.length} 个账号已到期被停用`;
  const lines = accounts.map((account) => accountLine(account));
  const intro = kind === 'expiring'
    ? '以下账号即将到期，到期后会被自动停用。如需继续使用，请联系实验室管理员续期。'
    : '以下账号已到期并停用。如需恢复使用，请联系实验室管理员续期或重新开通。';
  const text = `${who}，你好：\n\n${intro}\n\n${lines.map((line) => `· ${line}`).join('\n')}\n\n—— LiaoLab 服务器系统`;
  const html = `<p>${escapeHtml(who)}，你好：</p><p>${escapeHtml(intro)}</p><ul>${lines.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul><p>—— LiaoLab 服务器系统</p>`;
  return { subject, text, html };
}

export function buildAdminSummary(
  expiring: ExpiringAccount[],
  expired: ExpiringAccount[],
): { subject: string; text: string; html: string } | null {
  if (expiring.length === 0 && expired.length === 0) return null;
  const parts: string[] = [];
  if (expiring.length > 0) {
    parts.push(`即将到期 ${expiring.length} 项：`);
    parts.push(...expiring.map((account) => `· ${account.display_name ?? '未绑定成员'} · ${accountLine(account)}`));
  }
  if (expired.length > 0) {
    if (parts.length > 0) parts.push('');
    parts.push(`本轮已停用 ${expired.length} 项：`);
    parts.push(...expired.map((account) => `· ${account.display_name ?? '未绑定成员'} · ${accountLine(account)}`));
  }
  const subject = `[LiaoLab] 账号到期提醒：${expiring.length} 项即将到期，${expired.length} 项已停用`;
  const text = `${parts.join('\n')}\n\n—— LiaoLab 服务器系统`;
  const html = `<p>账号到期情况汇总：</p><ul>${parts.filter((line) => line !== '' && !line.endsWith('：')).map((line) => `<li>${escapeHtml(line.replace(/^· /, ''))}</li>`).join('')}</ul><p>—— LiaoLab 服务器系统</p>`;
  return { subject, text, html };
}

/** Writes the dedupe row; returns false when this notice already went out today. */
function claimNoticeSlot(db: SqliteDatabase, kind: string, subjectKey: string, today: string, channel: string): boolean {
  try {
    const info = db.prepare(
      `INSERT OR IGNORE INTO account_notice_log (kind, subject_key, sent_on, channel, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(kind, subjectKey, today, channel, nowIsoUtc());
    return info.changes > 0;
  } catch {
    return false;
  }
}

/**
 * Sends member digests + one admin summary. Every failure is contained: the
 * task log gets a short summary and the lifecycle job never fails because of
 * an unreachable mail server.
 */
export async function runAccountNotices(db: SqliteDatabase, options: NoticeRunOptions): Promise<string> {
  const now = options.now ?? new Date();
  const today = todayIso(now);
  const noticeDays = Math.max(1, Math.trunc(options.noticeDays ?? 7));
  const smtp = options.resolveSmtp();
  const expiring = listExpiringAccounts(db, { now, noticeDays });
  const expired = listExpiredByIds(db, {
    platform: options.expiredPlatformIds ?? [],
    server: options.expiredServerIds ?? [],
  });
  if (expiring.length === 0 && expired.length === 0) return 'notices: none due';
  if (!smtp) return `notices: ${expiring.length} expiring / ${expired.length} expired, smtp not configured`;

  let sent = 0;
  let failed = 0;

  // Group member-facing accounts by member (platform + server together).
  const byMember = new Map<number, { name: string; email: string; accounts: ExpiringAccount[]; kind: 'expiring' | 'expired' }>();
  const addToMember = (account: ExpiringAccount, kind: 'expiring' | 'expired'): void => {
    if (account.member_id === null || !account.email) return;
    const existing = byMember.get(account.member_id);
    if (existing) {
      existing.accounts.push(account);
      if (kind === 'expired') existing.kind = 'expired';
      return;
    }
    byMember.set(account.member_id, {
      name: account.display_name ?? '',
      email: account.email,
      accounts: [account],
      kind,
    });
  };
  for (const account of expiring) addToMember(account, 'expiring');
  for (const account of expired) addToMember(account, 'expired');

  for (const [memberId, group] of byMember) {
    if (!claimNoticeSlot(db, group.kind, `member:${memberId}`, today, 'email')) continue;
    const message = buildMemberNotice(group.name, group.accounts, group.kind);
    try {
      await options.send(smtp, {
        ...buildMessage({
          subject: message.subject,
          fromAddr: smtp.fromAddr,
          toAddrs: [group.email],
          textBody: message.text,
          htmlBody: message.html,
        }),
      });
      sent += 1;
    } catch {
      failed += 1;
    }
  }

  const admin = buildAdminSummary(expiring, expired);
  if (admin && smtp.toAddrs.length > 0 && claimNoticeSlot(db, 'summary', 'admin', today, 'email')) {
    try {
      await options.send(smtp, {
        ...buildMessage({
          subject: admin.subject,
          fromAddr: smtp.fromAddr,
          toAddrs: smtp.toAddrs,
          textBody: admin.text,
          htmlBody: admin.html,
        }),
      });
      sent += 1;
    } catch {
      failed += 1;
    }
  }

  return `notices: ${expiring.length} expiring / ${expired.length} expired, sent=${sent} failed=${failed}`;
}
