/**
 * Central role gate for the shared web console.
 *
 * Reads are open to every signed-in role; mutations are grouped by the least
 * privilege they need (`operator` for day-to-day alert/host actions, `admin`
 * for configuration, accounts and terminal access). The legacy single-admin
 * session has no `role`, so it resolves to `admin`; restricted user mode keeps
 * its own path allow-list and bypasses role checks.
 */
import type { RequestHandler } from 'express';

import { atLeast, isRole, type Role } from '../../auth/users';

type SqliteDatabase = import('better-sqlite3').Database;

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Paths any signed-in account may call regardless of method. */
const EXEMPT_PATHS = new Set([
  '/metrics',
  '/login',
  '/logout',
  '/setup',
  '/api/settings/password',
]);

const ADMIN_PREFIXES = [
  '/api/settings',
  '/api/access',
  '/api/system',
  '/api/ssh',
  '/api/sftp',
  '/api/audit',
];

const OPERATOR_PREFIXES = [
  '/api/alerts',
  '/api/reports/send',
  '/api/reports/',
];

/** Operator-level host actions (collection and checks). */
function isOperatorHostAction(path: string): boolean {
  return (
    path === '/api/settings/hosts/collect'
    || /^\/api\/settings\/hosts\/[^/]+\/collect$/.test(path)
    || /^\/api\/host\/[^/]+\/collect$/.test(path)
    || /^\/api\/host\/[^/]+\/checks\/run$/.test(path)
  );
}

/** Admin-level host/account mutations. */
function isAdminHostWrite(path: string): boolean {
  return (
    path.startsWith('/api/settings/hosts')
    || /^\/api\/host\/[^/]+\/users(\/|$)/.test(path)
  );
}

export function requiredRole(method: string, path: string): Role | null {
  if (READ_METHODS.has(method.toUpperCase()) || EXEMPT_PATHS.has(path)) {
    return null;
  }
  if (isOperatorHostAction(path)) return 'operator';
  if (isAdminHostWrite(path)) return 'admin';
  if (path === '/api/reports/send' || /^\/api\/reports\/[^/]+\/resend$/.test(path)) {
    return 'operator';
  }
  if (ADMIN_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))) {
    return 'admin';
  }
  if (OPERATOR_PREFIXES.some((prefix) => path === prefix || path.startsWith(prefix))) {
    return 'operator';
  }
  // Unknown mutations are denied to non-admins by default.
  return path.startsWith('/api/') ? 'admin' : null;
}

/** Resolves the effective role from the signed session or `web_users`. */
export function roleOf(db: SqliteDatabase, req: { app: { locals: Record<string, unknown> } }): Role {
  const locals = req.app.locals;
  const session = locals.session as
    | { getSession(req: unknown): { username?: string; role?: string; logged_in?: boolean } | null }
    | undefined;
  const data = session?.getSession(req) ?? null;
  if (isRole(data?.role)) return data.role;
  const username = data?.username;
  if (typeof username === 'string' && username !== '') {
    try {
      const row = db
        .prepare('SELECT role, disabled FROM web_users WHERE username = ?')
        .get(username) as { role?: unknown; disabled?: number } | undefined;
      if (row && Number(row.disabled ?? 0) === 0 && isRole(row.role)) {
        return row.role;
      }
    } catch {
      // Table missing on a very old database: treat as the legacy admin.
    }
  }
  return 'admin';
}

export interface RoleGateOptions {
  /** Restricted member mode keeps its dedicated allow-list. */
  mode?: string;
}

/** Builds the global role gate (installed after `usermode`). */
export function roleGate(db: SqliteDatabase, options: RoleGateOptions = {}): RequestHandler {
  return (req, res, next) => {
    if (options.mode === 'user') return next();
    const minimum = requiredRole(req.method, req.path);
    if (minimum === null) return next();
    const role = roleOf(db, req);
    if (atLeast(role, minimum)) return next();
    if (req.path.startsWith('/api/')) {
      return res.status(403).json({ error: 'forbidden', required: minimum });
    }
    return res.redirect('/');
  };
}

/** Route-level helper for handlers that are not covered by the path table. */
export function authorize(db: SqliteDatabase, minimum: Role): RequestHandler {
  return (req, res, next) => {
    if (atLeast(roleOf(db, req), minimum)) return next();
    if (req.path.startsWith('/api/')) {
      return res.status(403).json({ error: 'forbidden', required: minimum });
    }
    return res.redirect('/');
  };
}
