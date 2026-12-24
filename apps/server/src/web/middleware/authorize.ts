/**
 * Central role gate for the shared web console.
 *
 * Reads are open to every signed-in role; mutations are grouped by the least
 * privilege they need (`operator` for day-to-day alert/host actions, `admin`
 * for configuration, accounts and terminal access). The legacy single-admin
 * session has no `role`, so it resolves to `admin`; restricted user mode keeps
 * its own path allow-list and bypasses role checks.
 */
import type { Request, RequestHandler } from 'express';

import { atLeast, isRole, type Role } from '../../auth/users';
import { apiTokenPrincipal } from './api-token';

type SqliteDatabase = import('better-sqlite3').Database;

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Paths any signed-in account may call regardless of method. */
const EXEMPT_PATHS = new Set([
  '/metrics',
  '/mcp',
  '/login',
  '/logout',
  '/setup',
  '/api/setup',
  '/api/setup/status',
  '/api/version',
  '/api/auth/login',
  '/api/auth/logout',
  '/api/registration',
  '/api/registration/status',
  '/api/settings/password',
  '/api/my/password',
  '/api/my/profile',
  '/api/my/member',
  '/api/my/maintenance',
  '/api/my/link-requests',
  '/api/my/reservations',
  '/api/my/tokens',
]);

const ADMIN_PREFIXES = [
  '/api/settings',
  '/api/access',
  '/api/system',
  '/api/operations',
  '/api/ssh',
  '/api/sftp',
  '/api/audit',
  '/api/containers',
];

/** Sensitive read-only APIs: settings/secrets, accounts, audit, logs, runtime. */
const ADMIN_READ_PREFIXES = [
  '/api/settings',
  '/api/access',
  '/api/system',
  '/api/operations',
  '/api/ssh',
  '/api/sftp',
  '/api/logs',
  '/api/runtime',
  '/api/users/bulk',
  '/api/containers',
];

/** User-management read endpoints that are not covered by an admin prefix. */
const READ_ANY_PATHS = new Set([
  '/api/runtime',
  '/api/settings/silences',
]);

const ADMIN_READ_PATHS = new Set([
  '/api/users/operations',
  '/api/users/refresh-status',
  '/api/users/execute/status',
]);

/** Report endpoints are operator-readable; viewers cannot browse them. */
const OPERATOR_READ_PREFIXES = ['/api/reports'];

/** Server-user data is an operator view; viewers only get /api/my/summary. */
const OPERATOR_READ_PATHS = new Set([
  '/api/users',
  '/api/users/history',
  '/api/users/top',
]);

/** Admin-only pages; viewer/operator get redirected before rendering. */
const ADMIN_PAGES = new Set(['/settings', '/access', '/audit', '/terminal', '/operations']);

/** Operator-readable pages; viewers cannot browse them. */
const OPERATOR_PAGES = new Set(['/users', '/tasks', '/reports']);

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
  if (EXEMPT_PATHS.has(path)) return null;
  if (READ_METHODS.has(method.toUpperCase())) {
    // The collection-status endpoint is intentionally available to self-scoped
    // members (it is filtered by their host allow-list) even though it lives
    // under `/api/settings`.
    if (READ_ANY_PATHS.has(path)) return null;
    if (path === '/api/settings/hosts/collection-status') return null;
    // The task center is an operator tool; its audit/config siblings stay admin.
    if (path === '/api/system/tasks' || path.startsWith('/api/system/tasks/')) {
      return 'operator';
    }
    if (ADMIN_READ_PATHS.has(path)) return 'admin';
    if (OPERATOR_READ_PATHS.has(path)) return 'operator';
    if (ADMIN_READ_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))) {
      return 'admin';
    }
    if (OPERATOR_READ_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))) {
      return 'operator';
    }
    if (ADMIN_PAGES.has(path)) return 'admin';
    if (OPERATOR_PAGES.has(path)) return 'operator';
    return null;
  }
  if (isOperatorHostAction(path)) return 'operator';
  // Members manage their own container claims and personal tokens (self-scoped)
  // without the admin role; each route re-checks the member id from the session.
  if (
    path === '/api/my/container-claims'
    || path.startsWith('/api/my/container-claims/')
    || path === '/api/my/tokens'
    || path.startsWith('/api/my/tokens/')
  ) {
    return null;
  }
  // Self members may acknowledge/note their own visible alerts; the route
  // re-checks host scope before writing.
  if (/^\/api\/alerts\/\d+\/(ack|note)$/.test(path)) return null;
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
  const token = apiTokenPrincipal(req as { apiToken?: never });
  if (token) return token.role;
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

/** True when the process is the local desktop client and the request is loopback. */
export function isDesktopLoopback(req: Pick<Request, 'socket' | 'ip'>): boolean {
  if (process.env.SERVERMONITOR_DESKTOP !== '1') return false;
  const raw = req.socket?.remoteAddress || req.ip || '';
  const normalized = raw.startsWith('::ffff:') ? raw.slice(7) : raw;
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost';
}

/**
 * True when the request carries a signed-in session. `roleOf` deliberately
 * falls back to `admin` for the legacy single-admin session and for
 * auth-disabled deployments; terminal access must additionally prove that a
 * login happened, so anonymous visitors cannot drive SSH/SFTP through the UI.
 */
function isSignedIn(req: Request): boolean {
  const session = req.app.locals.session as
    | { getSession(req: unknown): { logged_in?: boolean } | null }
    | undefined;
  return session?.getSession(req)?.logged_in === true;
}

/**
 * Terminal/SFTP access: the local desktop client keeps its loopback bypass,
 * while a central-server client must be a signed-in administrator. The global
 * role gate protects mutations; this also covers read/list endpoints.
 */
export function canUseTerminal(db: SqliteDatabase, req: Request): boolean {
  if (isDesktopLoopback(req)) return true;
  return isSignedIn(req) && roleOf(db, req) === 'admin';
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

/**
 * Restrict `scope=self` members to their personal dashboard. Only the user
 * endpoints that are explicitly filtered by member links are reachable; the
 * admin-only user sub-APIs (operations, scan status, execute status) stay
 * closed. Everything else is redirected (pages) or denied (APIs) so a student
 * cannot browse the fleet.
 */
export function scopeGate(): RequestHandler {
  return (req, res, next) => {
    const token = apiTokenPrincipal(req);
    const session = req.app.locals['session']?.getSession?.(req) as
      | { scope?: string; role?: string; logged_in?: boolean }
      | null
      | undefined;
    const selfScoped = token
      ? token.scope === 'self'
      : session?.scope === 'self' || session?.role === 'viewer';
    if (!selfScoped) return next();
    const path = req.path;
    if (
      path === '/my'
      || path === '/mcp'
      || path === '/hosts'
      || path === '/alerts'
      || path.startsWith('/host/')
      || path === '/login'
      || path === '/logout'
      || path === '/api/settings/password'
      || path === '/api/setup'
      || path === '/api/setup/status'
      || path === '/api/version'
      || path === '/api/settings/hosts/collection-status'
      || path === '/api/settings/silences'
      || path === '/api/runtime'
      || path.startsWith('/api/my/')
      || path.startsWith('/api/auth/')
      || path.startsWith('/static/')
      || path.startsWith('/api/host/')
      || path === '/api/alerts'
      || path.startsWith('/api/alerts/')
      || path === '/favicon.ico'
    ) {
      return next();
    }
    if (path.startsWith('/api/')) {
      return res.status(403).json({ error: 'forbidden', scope: 'self' });
    }
    return res.redirect('/my');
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
