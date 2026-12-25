/**
 * Web console accounts and role-based access control.
 *
 * The legacy single-admin credential (`SECRET_ADMIN`) remains the source of
 * truth for the bootstrap account; on startup it is mirrored into `web_users`
 * so additional accounts can be managed without breaking existing installs.
 * Roles are ordered `viewer < operator < admin`.
 */
import { parseLifecycleDate } from '../storage/lifecycle';
import { nowIsoUtc } from '../storage/time';
import { hashPassword, verifyPassword } from '../web/security/password';

type SqliteDatabase = import('better-sqlite3').Database;

export type Role = 'admin' | 'operator' | 'viewer';
export type Scope = 'all' | 'self';
export const ROLES: readonly Role[] = ['viewer', 'operator', 'admin'];
export const ROLE_RANK: Record<Role, number> = { viewer: 1, operator: 2, admin: 3 };

export interface WebUserRow {
  id: number;
  username: string;
  role: Role;
  disabled: number;
  member_id: number | null;
  scope: Scope;
  must_change_password: number;
  last_login_at: string | null;
  expires_at: string | null;
  session_version: number;
  created_at: string;
}

export type WebUsersErrorCode =
  | 'invalid_username'
  | 'invalid_password'
  | 'invalid_role'
  | 'invalid_scope'
  | 'invalid_member'
  | 'invalid_expiry'
  | 'member_already_bound'
  | 'duplicate_username'
  | 'not_found'
  | 'last_admin';

export class WebUsersError extends Error {
  readonly code: WebUsersErrorCode;
  constructor(code: WebUsersErrorCode, message: string) {
    super(message);
    this.name = 'WebUsersError';
    this.code = code;
  }
}

export function isRole(value: unknown): value is Role {
  return value === 'admin' || value === 'operator' || value === 'viewer';
}

export function isScope(value: unknown): value is Scope {
  return value === 'all' || value === 'self';
}

export function atLeast(role: Role, minimum: Role): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[minimum];
}

function decode(row: Record<string, unknown>): WebUserRow {
  return {
    id: Number(row.id),
    username: String(row.username),
    role: isRole(row.role) ? row.role : 'viewer',
    disabled: Number(row.disabled ?? 0),
    member_id: row.member_id == null ? null : Number(row.member_id),
    scope: row.scope === 'self' ? 'self' : 'all',
    must_change_password: Number(row.must_change_password ?? 0),
    last_login_at: row.last_login_at == null ? null : String(row.last_login_at),
    expires_at: row.expires_at == null ? null : String(row.expires_at),
    session_version: Number(row.session_version ?? 1),
    created_at: String(row.created_at ?? ''),
  };
}

export function listWebUsers(db: SqliteDatabase): WebUserRow[] {
  const rows = db
    .prepare('SELECT id, username, role, disabled, member_id, scope, must_change_password, last_login_at, expires_at, session_version, created_at FROM web_users ORDER BY username')
    .all() as Array<Record<string, unknown>>;
  return rows.map(decode);
}

export interface WebUserCredentialRow extends WebUserRow {
  password_hash: string;
  salt: string;
  iterations: number;
}

export function findWebUser(db: SqliteDatabase, username: string): WebUserCredentialRow | null {
  const row = db
    .prepare(
      'SELECT id, username, password_hash, salt, iterations, role, disabled, member_id, scope, must_change_password, last_login_at, expires_at, session_version, created_at FROM web_users WHERE username = ?',
    )
    .get(username) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    ...decode(row),
    password_hash: String(row.password_hash ?? ''),
    salt: String(row.salt ?? ''),
    iterations: Number(row.iterations ?? 0),
  };
}

export function getWebUser(db: SqliteDatabase, id: number): WebUserRow | null {
  const row = db
    .prepare('SELECT id, username, role, disabled, member_id, scope, must_change_password, last_login_at, expires_at, session_version, created_at FROM web_users WHERE id = ?')
    .get(id) as Record<string, unknown> | undefined;
  return row ? decode(row) : null;
}

export function countAdmins(db: SqliteDatabase): number {
  const row = db
    .prepare("SELECT COUNT(*) AS c FROM web_users WHERE role = 'admin' AND disabled = 0")
    .get() as { c: number };
  return Number(row.c);
}

function assertAdminRemains(db: SqliteDatabase, id: number, next: { role?: Role; disabled?: boolean }): void {
  const current = getWebUser(db, id);
  if (!current || current.role !== 'admin' || current.disabled !== 0) return;
  if (next.role === 'admin' && next.disabled !== true) return;
  if (countAdmins(db) <= 1) {
    throw new WebUsersError('last_admin', '至少保留一个启用的管理员账号');
  }
}

function assertScopeForRole(role: Role, scope: Scope): void {
  if (role === 'viewer' && scope === 'all') {
    throw new WebUsersError('invalid_scope', '普通成员只能查看本人关联的服务器');
  }
}

function validateNewPassword(value: unknown): string {
  if (typeof value !== 'string' || value.length < 8) {
    throw new WebUsersError('invalid_password', '密码长度至少 8 位');
  }
  if (value.length > 256) {
    throw new WebUsersError('invalid_password', '密码过长（最多 256 字符）');
  }
  return value;
}

export function createWebUser(
  db: SqliteDatabase,
  input: {
    username: unknown;
    password: unknown;
    role: unknown;
    memberId?: unknown;
    scope?: unknown;
    mustChangePassword?: unknown;
    expiresAt?: unknown;
    /** Marks invite-code self-registered accounts (excluded from auto-matching). */
    selfRegistered?: unknown;
  },
): WebUserRow {
  const username = typeof input.username === 'string' ? input.username.trim() : '';
  if (!username || username.length > 64) {
    throw new WebUsersError('invalid_username', '用户名不能为空且不超过 64 个字符');
  }
  if (!isRole(input.role)) {
    throw new WebUsersError('invalid_role', '角色无效');
  }
  if (input.scope !== undefined && !isScope(input.scope)) {
    throw new WebUsersError('invalid_scope', '可见范围无效');
  }
  const password = validateNewPassword(input.password);
  if (findWebUser(db, username)) {
    throw new WebUsersError('duplicate_username', '用户名已存在');
  }
  const hashed = hashPassword(password);
  const at = nowIsoUtc();
  const memberId = input.memberId === undefined || input.memberId === null
    ? null
    : Number(input.memberId);
  if (memberId !== null && (!Number.isInteger(memberId) || memberId <= 0)) {
    throw new WebUsersError('invalid_member', '关联成员无效');
  }
  if (memberId !== null) {
    const exists = db.prepare('SELECT 1 FROM members WHERE id = ?').get(memberId);
    if (!exists) throw new WebUsersError('invalid_member', '关联成员不存在');
    const bound = db.prepare('SELECT 1 FROM web_users WHERE member_id = ?').get(memberId);
    if (bound) throw new WebUsersError('member_already_bound', '该成员已有平台账号');
  }
  const scope: Scope = input.scope === undefined
    ? (input.role === 'viewer' ? 'self' : 'all')
    : input.scope as Scope;
  assertScopeForRole(input.role, scope);
  const mustChange = input.mustChangePassword === true ? 1 : 0;
  const selfRegistered = input.selfRegistered === true ? 1 : 0;
  let expiresAt: string | null = null;
  try {
    expiresAt = parseLifecycleDate(input.expiresAt, 'expires_at');
  } catch (error) {
    throw new WebUsersError('invalid_expiry', (error as Error).message);
  }
  const info = db
    .prepare(
      'INSERT INTO web_users (username, password_hash, salt, iterations, role, disabled, member_id, scope, must_change_password, self_registered, expires_at, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)',
    )
    .run(username, hashed.hash, hashed.salt, hashed.iterations, input.role, memberId, scope, mustChange, selfRegistered, expiresAt, at);
  return getWebUser(db, Number(info.lastInsertRowid)) as WebUserRow;
}

export function updateWebUser(
  db: SqliteDatabase,
  id: number,
  input: {
    role?: unknown;
    disabled?: unknown;
    password?: unknown;
    memberId?: unknown;
    scope?: unknown;
    mustChangePassword?: unknown;
    expiresAt?: unknown;
  },
): WebUserRow {
  const current = getWebUser(db, id);
  if (!current) {
    throw new WebUsersError('not_found', '账号不存在');
  }
  const nextRole = input.role === undefined ? current.role : input.role;
  if (!isRole(nextRole)) {
    throw new WebUsersError('invalid_role', '角色无效');
  }
  if (input.scope !== undefined && !isScope(input.scope)) {
    throw new WebUsersError('invalid_scope', '可见范围无效');
  }
  const nextDisabled = input.disabled === undefined ? current.disabled !== 0 : input.disabled === true;
  let nextScope: Scope = input.scope === undefined ? current.scope : input.scope as Scope;
  if (nextRole === 'viewer' && nextScope === 'all') {
    if (input.scope !== undefined) {
      throw new WebUsersError('invalid_scope', '普通成员只能查看本人关联的服务器');
    }
    nextScope = 'self';
  }
  assertAdminRemains(db, id, { role: nextRole, disabled: nextDisabled });

  const assignments = ['role = ?', 'disabled = ?'];
  const values: Array<string | number | null> = [nextRole, nextDisabled ? 1 : 0];
  let bumpSessionVersion = nextRole !== current.role || nextDisabled !== (current.disabled !== 0);
  if (input.scope !== undefined || nextScope !== current.scope) {
    assignments.push('scope = ?');
    values.push(nextScope);
    bumpSessionVersion = bumpSessionVersion || nextScope !== current.scope;
  }
  if (input.memberId !== undefined) {
    const memberId = input.memberId === null ? null : Number(input.memberId);
    if (memberId !== null) {
      if (!Number.isInteger(memberId) || memberId <= 0) {
        throw new WebUsersError('invalid_member', '关联成员无效');
      }
      if (!db.prepare('SELECT 1 FROM members WHERE id = ?').get(memberId)) {
        throw new WebUsersError('invalid_member', '关联成员不存在');
      }
      const bound = db.prepare('SELECT id FROM web_users WHERE member_id = ? AND id != ?').get(memberId, id);
      if (bound) throw new WebUsersError('member_already_bound', '该成员已有平台账号');
    }
    assignments.push('member_id = ?');
    values.push(memberId);
    bumpSessionVersion = bumpSessionVersion || memberId !== current.member_id;
  }
  if (input.expiresAt !== undefined) {
    let expiresAt: string | null;
    try {
      expiresAt = parseLifecycleDate(input.expiresAt, 'expires_at');
    } catch (error) {
      throw new WebUsersError('invalid_expiry', (error as Error).message);
    }
    assignments.push('expires_at = ?');
    values.push(expiresAt);
  }
  if (input.mustChangePassword !== undefined && input.password === undefined) {
    assignments.push('must_change_password = ?');
    values.push(input.mustChangePassword === true ? 1 : 0);
  }
  if (input.password !== undefined) {
    const password = validateNewPassword(input.password);
    const hashed = hashPassword(password);
    assignments.push('password_hash = ?', 'salt = ?', 'iterations = ?', 'must_change_password = 0');
    values.push(hashed.hash, hashed.salt, hashed.iterations);
    bumpSessionVersion = true;
  }
  if (bumpSessionVersion) assignments.push('session_version = session_version + 1');
  values.push(id);
  db.prepare(`UPDATE web_users SET ${assignments.join(', ')} WHERE id = ?`).run(...values);
  if (nextDisabled && current.disabled === 0 && current.member_id !== null) {
    try {
      db.prepare('DELETE FROM api_tokens WHERE member_id = ?').run(current.member_id);
    } catch {
      // Schemas predating api_tokens can safely skip token revocation.
    }
  }
  return getWebUser(db, id) as WebUserRow;
}

export function deleteWebUser(db: SqliteDatabase, id: number): void {
  const current = getWebUser(db, id);
  if (!current) {
    throw new WebUsersError('not_found', '账号不存在');
  }
  assertAdminRemains(db, id, { disabled: true });
  db.prepare('DELETE FROM web_users WHERE id = ?').run(id);
  if (current.member_id !== null) {
    try {
      db.prepare('DELETE FROM api_tokens WHERE member_id = ?').run(current.member_id);
    } catch {
      // Schemas predating api_tokens can safely skip token revocation.
    }
  }
}

/** Verifies a `web_users` login; disabled or unknown accounts never pass. */
export function verifyWebUser(
  db: SqliteDatabase,
  username: string,
  password: string,
): WebUserRow | null {
  const row = findWebUser(db, username);
  if (!row || row.disabled !== 0) return null;
  const ok = verifyPassword(password, {
    hash: row.password_hash,
    salt: row.salt,
    iterations: row.iterations,
  });
  if (!ok) return null;
  return {
    id: row.id,
    username: row.username,
    role: row.role,
    disabled: row.disabled,
    member_id: row.member_id,
    scope: row.scope,
    must_change_password: row.must_change_password,
    last_login_at: row.last_login_at,
    expires_at: row.expires_at,
    session_version: row.session_version,
    created_at: row.created_at,
  };
}

/**
 * Mirrors the legacy admin blob into `web_users` when the table is empty.
 * Existing rows are left untouched, so a renamed admin is not duplicated.
 */
export function ensureAdminUser(
  db: SqliteDatabase,
  credential: { username?: string; hash: string; salt: string; iterations: number } | null,
): void {
  if (!credential) return;
  const row = db.prepare('SELECT COUNT(*) AS c FROM web_users').get() as { c: number };
  if (Number(row.c) > 0) return;
  db.prepare(
    "INSERT INTO web_users (username, password_hash, salt, iterations, role, disabled, created_at) VALUES (?, ?, ?, ?, 'admin', 0, ?)",
  ).run(credential.username || 'admin', credential.hash, credential.salt, credential.iterations, nowIsoUtc());
}

/** Keeps the mirrored admin row in sync after a legacy password change. */
export function syncAdminCredential(
  db: SqliteDatabase,
  username: string,
  hashed: { hash: string; salt: string; iterations: number },
): void {
  const existing = findWebUser(db, username);
  if (existing) {
    db.prepare(
      "UPDATE web_users SET password_hash = ?, salt = ?, iterations = ?, role = 'admin', disabled = 0, session_version = session_version + 1 WHERE id = ?",
    ).run(hashed.hash, hashed.salt, hashed.iterations, existing.id);
    return;
  }
  db.prepare(
    "INSERT INTO web_users (username, password_hash, salt, iterations, role, disabled, created_at) VALUES (?, ?, ?, ?, 'admin', 0, ?)",
  ).run(username, hashed.hash, hashed.salt, hashed.iterations, nowIsoUtc());
}
