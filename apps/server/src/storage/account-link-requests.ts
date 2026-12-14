/**
 * Member-raised account binding requests.
 *
 * The dual-name model (platform display name + server login) can still leave a
 * member's own Linux account unmatched when the login differs from every alias
 * on record. Members can ask for the binding from their own account settings
 * instead of needing an admin to guess; an admin approves or rejects here and
 * approval writes the same manual link the matching screen would.
 */
import { addUsernameAliases, linkAccountToMember, type ServerAccountLinkRow } from './members';
import { nowIsoUtc } from './time';

type SqliteDatabase = import('better-sqlite3').Database;

export type LinkRequestStatus = 'pending' | 'approved' | 'rejected';

export interface LinkRequestRow {
  id: number;
  member_id: number;
  display_name: string | null;
  host_name: string;
  username: string;
  note: string | null;
  status: LinkRequestStatus;
  created_at: string;
  created_by: string | null;
  handled_at: string | null;
  handled_by: string | null;
  handle_note: string | null;
}

export class LinkRequestError extends Error {
  readonly code:
    | 'invalid_username'
    | 'invalid_host'
    | 'duplicate_pending'
    | 'not_found'
    | 'already_handled'
    | 'link_failed';

  constructor(code: LinkRequestError['code'], message: string) {
    super(message);
    this.name = 'LinkRequestError';
    this.code = code;
  }
}

interface RawRow {
  id: number;
  member_id: number;
  display_name: string | null;
  host_name: string;
  username: string;
  note: string | null;
  status: string;
  created_at: string;
  created_by: string | null;
  handled_at: string | null;
  handled_by: string | null;
  handle_note: string | null;
}

function decode(row: RawRow): LinkRequestRow {
  return {
    id: Number(row.id),
    member_id: Number(row.member_id),
    display_name: row.display_name ?? null,
    host_name: String(row.host_name),
    username: String(row.username),
    note: row.note ?? null,
    status: row.status as LinkRequestStatus,
    created_at: String(row.created_at),
    created_by: row.created_by ?? null,
    handled_at: row.handled_at ?? null,
    handled_by: row.handled_by ?? null,
    handle_note: row.handle_note ?? null,
  };
}

/** Linux login names never contain spaces or separators. */
export function normalizeRequestUsername(value: unknown): string {
  const username = typeof value === 'string' ? value.trim() : '';
  if (!/^[A-Za-z0-9._-]{1,32}$/.test(username)) {
    throw new LinkRequestError('invalid_username', '服务器用户名只能包含字母、数字、点、下划线和短横线');
  }
  return username;
}

export function normalizeRequestHost(value: unknown): string {
  const host = typeof value === 'string' ? value.trim() : '';
  if (host === '' || host.length > 128) {
    throw new LinkRequestError('invalid_host', '请选择要绑定的主机');
  }
  return host;
}

export function createLinkRequest(
  db: SqliteDatabase,
  input: { memberId: number; hostName: unknown; username: unknown; note?: unknown; createdBy?: string | null },
): LinkRequestRow {
  const host = normalizeRequestHost(input.hostName);
  const username = normalizeRequestUsername(input.username);
  const note = typeof input.note === 'string' && input.note.trim() !== '' ? input.note.trim().slice(0, 500) : null;
  const existing = db.prepare(
    `SELECT id FROM account_link_requests
      WHERE member_id = ? AND host_name = ? AND username = ? AND status = 'pending'`,
  ).get(input.memberId, host, username) as { id?: number } | undefined;
  if (existing) {
    throw new LinkRequestError('duplicate_pending', '已有一条相同的待处理申请');
  }
  const at = nowIsoUtc();
  const info = db.prepare(
    `INSERT INTO account_link_requests
       (member_id, host_name, username, note, status, created_at, created_by)
     VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
  ).run(input.memberId, host, username, note, at, input.createdBy ?? null);
  return getLinkRequest(db, Number(info.lastInsertRowid)) as LinkRequestRow;
}

export function getLinkRequest(db: SqliteDatabase, id: number): LinkRequestRow | null {
  const row = db.prepare(
    `SELECT r.*, m.display_name FROM account_link_requests r
       LEFT JOIN members m ON m.id = r.member_id WHERE r.id = ?`,
  ).get(id) as RawRow | undefined;
  return row ? decode(row) : null;
}

export function listLinkRequests(
  db: SqliteDatabase,
  options: { status?: LinkRequestStatus | 'all'; memberId?: number; host?: string } = {},
): LinkRequestRow[] {
  const clauses: string[] = [];
  const values: Array<string | number> = [];
  const status = options.status ?? 'pending';
  if (status !== 'all') {
    clauses.push('r.status = ?');
    values.push(status);
  }
  if (options.memberId !== undefined) {
    clauses.push('r.member_id = ?');
    values.push(options.memberId);
  }
  if (options.host !== undefined && options.host.trim() !== '') {
    clauses.push('r.host_name = ?');
    values.push(options.host.trim());
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db.prepare(
    `SELECT r.*, m.display_name FROM account_link_requests r
       LEFT JOIN members m ON m.id = r.member_id
       ${where}
       ORDER BY CASE r.status WHEN 'pending' THEN 0 ELSE 1 END, r.created_at DESC`,
  ).all(...values) as RawRow[];
  return rows.map(decode);
}

/**
 * Approves a request: writes the manual link and adds the login as a member
 * alias so later reconciliations keep the binding.
 */
export function approveLinkRequest(
  db: SqliteDatabase,
  id: number,
  actor: string | null,
  note?: unknown,
): { request: LinkRequestRow; link: ServerAccountLinkRow } {
  const request = getLinkRequest(db, id);
  if (!request) throw new LinkRequestError('not_found', '申请不存在');
  if (request.status !== 'pending') throw new LinkRequestError('already_handled', '该申请已处理');
  let link: ServerAccountLinkRow;
  try {
    link = linkAccountToMember(db, request.host_name, request.username, request.member_id, actor);
  } catch (error) {
    throw new LinkRequestError('link_failed', error instanceof Error ? error.message : '绑定失败');
  }
  try {
    addUsernameAliases(db, request.member_id, [request.username]);
  } catch {
    // The link itself is authoritative; aliases are best-effort.
  }
  const at = nowIsoUtc();
  db.prepare(
    `UPDATE account_link_requests SET status = 'approved', handled_at = ?, handled_by = ?, handle_note = ?
      WHERE id = ?`,
  ).run(at, actor, typeof note === 'string' && note.trim() !== '' ? note.trim().slice(0, 500) : null, id);
  return { request: getLinkRequest(db, id) as LinkRequestRow, link };
}

export function rejectLinkRequest(
  db: SqliteDatabase,
  id: number,
  actor: string | null,
  note?: unknown,
): LinkRequestRow {
  const request = getLinkRequest(db, id);
  if (!request) throw new LinkRequestError('not_found', '申请不存在');
  if (request.status !== 'pending') throw new LinkRequestError('already_handled', '该申请已处理');
  const at = nowIsoUtc();
  db.prepare(
    `UPDATE account_link_requests SET status = 'rejected', handled_at = ?, handled_by = ?, handle_note = ?
      WHERE id = ?`,
  ).run(at, actor, typeof note === 'string' && note.trim() !== '' ? note.trim().slice(0, 500) : null, id);
  return getLinkRequest(db, id) as LinkRequestRow;
}

/** Links currently attached to one member, for the self-service page. */
export function listMemberLinks(db: SqliteDatabase, memberId: number): ServerAccountLinkRow[] {
  const rows = db.prepare(
    `SELECT l.*, m.display_name FROM server_account_links l
       LEFT JOIN members m ON m.id = l.member_id
      WHERE l.member_id = ?
      ORDER BY l.host_name, l.username`,
  ).all(memberId) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    id: Number(row['id']),
    host_name: String(row['host_name']),
    username: String(row['username']),
    member_id: row['member_id'] == null ? null : Number(row['member_id']),
    status: String(row['status']) as ServerAccountLinkRow['status'],
    source: (row['source'] as ServerAccountLinkRow['source']) ?? null,
    confidence: Number(row['confidence'] ?? 0),
    candidate_member_ids_json: (row['candidate_member_ids_json'] as string | null) ?? null,
    manual: Number(row['manual'] ?? 0),
    last_seen_at: (row['last_seen_at'] as string | null) ?? null,
    created_at: String(row['created_at']),
    updated_at: String(row['updated_at']),
    confirmed_by: (row['confirmed_by'] as string | null) ?? null,
    confirmed_at: (row['confirmed_at'] as string | null) ?? null,
    expires_at: (row['expires_at'] as string | null) ?? null,
    disabled_at: (row['disabled_at'] as string | null) ?? null,
    disabled_reason: (row['disabled_reason'] as string | null) ?? null,
    disabled_by: (row['disabled_by'] as string | null) ?? null,
    display_name: (row['display_name'] as string | null) ?? null,
  }));
}
