/**
 * Web console accounts and role-based access control.
 *
 * The legacy single-admin credential (`SECRET_ADMIN`) remains the source of
 * truth for the bootstrap account; on startup it is mirrored into `web_users`
 * so additional accounts can be managed without breaking existing installs.
 * Roles are ordered `viewer < operator < admin`.
 */
import { nowIsoUtc } from '../storage/time';
import { hashPassword, verifyPassword } from '../web/security/password';

type SqliteDatabase = import('better-sqlite3').Database;

export type Role = 'admin' | 'operator' | 'viewer';
export const ROLES: readonly Role[] = ['viewer', 'operator', 'admin'];
export const ROLE_RANK: Record<Role, number> = { viewer: 1, operator: 2, admin: 3 };

export interface WebUserRow {
  id: number;
  username: string;
  role: Role;
  disabled: number;
  created_at: string;
}

export type WebUsersErrorCode =
  | 'invalid_username'
  | 'invalid_password'
  | 'invalid_role'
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

export function atLeast(role: Role, minimum: Role): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[minimum];
}

function decode(row: Record<string, unknown>): WebUserRow {
  return {
    id: Number(row.id),
    username: String(row.username),
    role: isRole(row.role) ? row.role : 'viewer',
    disabled: Number(row.disabled ?? 0),
    created_at: String(row.created_at ?? ''),
  };
}

export function listWebUsers(db: SqliteDatabase): WebUserRow[] {
  const rows = db
    .prepare('SELECT id, username, role, disabled, created_at FROM web_users ORDER BY username')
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
      'SELECT id, username, password_hash, salt, iterations, role, disabled, created_at FROM web_users WHERE username = ?',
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
    .prepare('SELECT id, username, role, disabled, created_at FROM web_users WHERE id = ?')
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

function validateNewPassword(value: unknown): string {
  if (typeof value !== 'string' || value.length < 8) {
    throw new WebUsersError('invalid_password', '密码长度至少 8 位');
  }
  return value;
}

export function createWebUser(
  db: SqliteDatabase,
  input: { username: unknown; password: unknown; role: unknown },
): WebUserRow {
  const username = typeof input.username === 'string' ? input.username.trim() : '';
  if (!username || username.length > 64) {
    throw new WebUsersError('invalid_username', '用户名不能为空且不超过 64 个字符');
  }
  if (!isRole(input.role)) {
    throw new WebUsersError('invalid_role', '角色无效');
  }
  const password = validateNewPassword(input.password);
  if (findWebUser(db, username)) {
    throw new WebUsersError('duplicate_username', '用户名已存在');
  }
  const hashed = hashPassword(password);
  const at = nowIsoUtc();
  const info = db
    .prepare(
      'INSERT INTO web_users (username, password_hash, salt, iterations, role, disabled, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)',
    )
    .run(username, hashed.hash, hashed.salt, hashed.iterations, input.role, at);
  return {
    id: Number(info.lastInsertRowid),
    username,
    role: input.role,
    disabled: 0,
    created_at: at,
  };
}

export function updateWebUser(
  db: SqliteDatabase,
  id: number,
  input: { role?: unknown; disabled?: unknown; password?: unknown },
): WebUserRow {
  const current = getWebUser(db, id);
  if (!current) {
    throw new WebUsersError('not_found', '账号不存在');
  }
  const nextRole = input.role === undefined ? current.role : input.role;
  if (!isRole(nextRole)) {
    throw new WebUsersError('invalid_role', '角色无效');
  }
  const nextDisabled = input.disabled === undefined ? current.disabled !== 0 : input.disabled === true;
  assertAdminRemains(db, id, { role: nextRole, disabled: nextDisabled });

  const assignments = ['role = ?', 'disabled = ?'];
  const values: Array<string | number> = [nextRole, nextDisabled ? 1 : 0];
  if (input.password !== undefined) {
    const password = validateNewPassword(input.password);
    const hashed = hashPassword(password);
    assignments.push('password_hash = ?', 'salt = ?', 'iterations = ?');
    values.push(hashed.hash, hashed.salt, hashed.iterations);
  }
  values.push(id);
  db.prepare(`UPDATE web_users SET ${assignments.join(', ')} WHERE id = ?`).run(...values);
  return getWebUser(db, id) as WebUserRow;
}

export function deleteWebUser(db: SqliteDatabase, id: number): void {
  const current = getWebUser(db, id);
  if (!current) {
    throw new WebUsersError('not_found', '账号不存在');
  }
  assertAdminRemains(db, id, { disabled: true });
  db.prepare('DELETE FROM web_users WHERE id = ?').run(id);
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
      "UPDATE web_users SET password_hash = ?, salt = ?, iterations = ?, role = 'admin', disabled = 0 WHERE id = ?",
    ).run(hashed.hash, hashed.salt, hashed.iterations, existing.id);
    return;
  }
  db.prepare(
    "INSERT INTO web_users (username, password_hash, salt, iterations, role, disabled, created_at) VALUES (?, ?, ?, ?, 'admin', 0, ?)",
  ).run(username, hashed.hash, hashed.salt, hashed.iterations, nowIsoUtc());
}
