/**
 * Read-only API tokens for automation and external dashboards.
 *
 * The raw token is returned once at creation and never stored; only a SHA-256
 * hash is persisted. Tokens are deliberately read-only (GET/HEAD) so they can
 * never mutate the fleet without a logged-in administrator and CSRF token.
 */
import { createHash, randomBytes } from 'node:crypto';

import { atLeast, ROLES, isScope, type Role, type Scope } from '../auth/users';
import { getMember } from './members';

type SqliteDatabase = import('better-sqlite3').Database;

export const API_TOKEN_PREFIX = 'smk_';

export interface ApiTokenRow {
  id: number;
  name: string;
  role: Role;
  scope: Scope;
  member_id: number | null;
  member_name: string | null;
  expires_at: string | null;
  last_used_at: string | null;
  created_at: string;
  created_by: string | null;
}

export interface CreateApiTokenInput {
  name: string;
  role: Role;
  scope?: Scope;
  memberId?: number | null;
  expiresAt?: string | null;
  actor?: string | null;
}

export interface CreatedApiToken {
  token: string;
  record: ApiTokenRow;
}

export class ApiTokenError extends Error {
  constructor(
    public readonly code:
      | 'invalid_name'
      | 'invalid_role'
      | 'invalid_scope'
      | 'invalid_member'
      | 'not_found',
    message: string,
  ) {
    super(message);
    this.name = 'ApiTokenError';
  }
}

interface RawTokenRow {
  id: number;
  name: string;
  token_hash: string;
  role: string;
  scope: string;
  member_id: number | null;
  expires_at: string | null;
  last_used_at: string | null;
  created_at: string;
  created_by: string | null;
  member_name: string | null;
}

export interface VerifiedApiToken {
  id: number;
  name: string;
  role: Role;
  scope: Scope;
  member_id: number | null;
}

const HASH_RE = /^[a-f0-9]{64}$/;

function nowIso(now?: Date): string {
  return (now ?? new Date()).toISOString();
}

function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function normalizeDate(value: string | null | undefined, field: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new ApiTokenError('invalid_member', `${field} 不是有效日期`);
  }
  return date.toISOString();
}

function decode(row: RawTokenRow): ApiTokenRow {
  return {
    id: row.id,
    name: row.name,
    role: row.role as Role,
    scope: row.scope as Scope,
    member_id: row.member_id,
    member_name: row.member_name,
    expires_at: row.expires_at,
    last_used_at: row.last_used_at,
    created_at: row.created_at,
    created_by: row.created_by,
  };
}

const SELECT_COLUMNS = `t.id, t.name, t.token_hash, t.role, t.scope, t.member_id,
  t.expires_at, t.last_used_at, t.created_at, t.created_by, m.display_name AS member_name`;

export function listApiTokens(db: SqliteDatabase): ApiTokenRow[] {
  const rows = db
    .prepare(
      `SELECT ${SELECT_COLUMNS}
         FROM api_tokens t
         LEFT JOIN members m ON m.id = t.member_id
        ORDER BY t.id DESC`,
    )
    .all() as RawTokenRow[];
  return rows.map(decode);
}

export interface MemberTokenLimit {
  /** Highest role the caller is permitted to view/revoke (defaults to `viewer`). */
  maxRole?: Role;
  /** Whether the caller may view/revoke `scope='all'` tokens (defaults to `false`). */
  allowAllScope?: boolean;
}

function tokenWithinLimit(
  row: Pick<ApiTokenRow, 'role' | 'scope'>,
  limit: MemberTokenLimit = {},
): boolean {
  const maxRole = limit.maxRole ?? 'viewer';
  const allowAllScope = limit.allowAllScope === true;
  if (!atLeast(maxRole, row.role)) return false;
  if (!allowAllScope && row.scope !== 'self') return false;
  return true;
}

/**
 * Lists API tokens bound to one laboratory member, filtered to the caller's
 * manageable role/scope ceiling (defaults to `viewer / self` for least privilege).
 */
export function listMemberApiTokens(
  db: SqliteDatabase,
  memberId: number,
  limit: MemberTokenLimit = {},
): ApiTokenRow[] {
  const rows = db
    .prepare(
      `SELECT ${SELECT_COLUMNS}
         FROM api_tokens t
         LEFT JOIN members m ON m.id = t.member_id
        WHERE t.member_id = ?
        ORDER BY t.id DESC`,
    )
    .all(memberId) as RawTokenRow[];
  return rows.map(decode).filter((row) => tokenWithinLimit(row, limit));
}

/**
 * Revokes an API token owned by `memberId`, provided it does not exceed the
 * caller's manageable role/scope ceiling (defaults to `viewer / self`).
 */
export function revokeMemberApiToken(
  db: SqliteDatabase,
  id: number,
  memberId: number,
  limit: MemberTokenLimit = {},
): boolean {
  const row = db
    .prepare('SELECT role, scope FROM api_tokens WHERE id = ? AND member_id = ?')
    .get(id, memberId) as { role: string; scope: string } | undefined;
  if (!row) return false;
  if (!tokenWithinLimit({ role: row.role as Role, scope: row.scope as Scope }, limit)) {
    return false;
  }
  const result = db.prepare('DELETE FROM api_tokens WHERE id = ? AND member_id = ?').run(id, memberId);
  return result.changes > 0;
}

/** Revokes every API token bound to a laboratory member (e.g. on disable/delete). */
export function revokeTokensForMember(db: SqliteDatabase, memberId: number): number {
  const result = db.prepare('DELETE FROM api_tokens WHERE member_id = ?').run(memberId);
  return result.changes;
}

export function createApiToken(db: SqliteDatabase, input: CreateApiTokenInput): CreatedApiToken {
  const name = String(input.name ?? '').trim();
  if (name.length === 0 || name.length > 64) {
    throw new ApiTokenError('invalid_name', '令牌名称长度需为 1-64 个字符');
  }
  if (!ROLES.includes(input.role)) {
    throw new ApiTokenError('invalid_role', '角色无效');
  }
  const scope: Scope = input.scope ?? (input.role === 'viewer' ? 'self' : 'all');
  if (!isScope(scope)) {
    throw new ApiTokenError('invalid_scope', '可见范围无效');
  }
  const memberId = input.memberId ?? null;
  if (scope === 'self' && memberId === null) {
    throw new ApiTokenError('invalid_member', '可见范围为 self 时必须指定成员');
  }
  if (memberId !== null && !getMember(db, memberId)) {
    throw new ApiTokenError('invalid_member', '成员不存在');
  }
  const expiresAt = normalizeDate(input.expiresAt, 'expires_at');
  const token = `${API_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  const createdAt = nowIso();
  const result = db
    .prepare(
      `INSERT INTO api_tokens
         (name, token_hash, role, scope, member_id, expires_at, last_used_at, created_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
    )
    .run(
      name,
      hashToken(token),
      input.role,
      scope,
      memberId,
      expiresAt,
      createdAt,
      input.actor ?? null,
    );
  const record = getApiToken(db, Number(result.lastInsertRowid));
  if (!record) {
    throw new ApiTokenError('not_found', '令牌创建后读取失败');
  }
  return { token, record };
}

export function getApiToken(db: SqliteDatabase, id: number): ApiTokenRow | null {
  const row = db
    .prepare(
      `SELECT ${SELECT_COLUMNS}
         FROM api_tokens t
         LEFT JOIN members m ON m.id = t.member_id
        WHERE t.id = ?`,
    )
    .get(id) as RawTokenRow | undefined;
  return row ? decode(row) : null;
}

/** Verify a raw token; updates `last_used_at` at most once per minute. */
export function verifyApiToken(
  db: SqliteDatabase,
  token: string,
  now: Date = new Date(),
): VerifiedApiToken | null {
  if (!token.startsWith(API_TOKEN_PREFIX)) return null;
  const hash = hashToken(token);
  if (!HASH_RE.test(hash)) return null;
  const row = db
    .prepare(
      `SELECT id, name, role, scope, member_id, expires_at, last_used_at
         FROM api_tokens WHERE token_hash = ?`,
    )
    .get(hash) as Pick<RawTokenRow, 'id' | 'name' | 'role' | 'scope' | 'member_id' | 'expires_at' | 'last_used_at'> | undefined;
  if (!row) return null;
  if (row.expires_at && Date.parse(row.expires_at) <= now.getTime()) return null;
  if (row.member_id !== null) {
    try {
      const member = db
        .prepare('SELECT status FROM members WHERE id = ?')
        .get(row.member_id) as { status?: string } | undefined;
      if (!member || member.status === 'disabled') return null;
      const login = db
        .prepare('SELECT disabled FROM web_users WHERE member_id = ?')
        .get(row.member_id) as { disabled?: number } | undefined;
      if (login && Number(login.disabled) !== 0) return null;
    } catch {
      // Older test schemas without members/web_users fall through.
    }
  }
  const last = row.last_used_at ? Date.parse(row.last_used_at) : 0;
  if (!Number.isFinite(last) || now.getTime() - last >= 60_000) {
    try {
      db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(now.toISOString(), row.id);
    } catch {
      // Usage telemetry must never break authentication.
    }
  }
  return {
    id: row.id,
    name: row.name,
    role: row.role as Role,
    scope: row.scope as Scope,
    member_id: row.member_id,
  };
}

export function revokeApiToken(db: SqliteDatabase, id: number): boolean {
  const result = db.prepare('DELETE FROM api_tokens WHERE id = ?').run(id);
  return result.changes > 0;
}
