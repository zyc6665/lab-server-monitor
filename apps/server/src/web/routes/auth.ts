/**
 * Authentication routes — the Express equivalent of
 * `servermanage/web/routes/auth.py` (P2 Task 9).
 *
 * Implements first-run setup, login/logout and the admin password-change API,
 * mirroring the Python oracle field names, error messages, redirect targets and
 * status codes:
 *
 *   GET/POST /setup                       first-run admin creation (legacy web)
 *   GET      /login                       login form (legacy web)
 *   POST     /login                       login submit (rate limited)
 *   POST     /logout                      destroy the session (legacy web)
 *   GET      /api/setup/status            first-run status for the native client
 *   POST     /api/setup                   first-run admin creation (JSON)
 *   POST     /api/auth/login              login for the native client
 *   POST     /api/auth/logout             destroy the session (JSON)
 *   POST     /api/settings/password       change the admin password
 *
 * The session/CSRF/setup-gate middlewares are installed by `createWebApp`; this
 * module only registers route handlers and therefore reads the shared
 * `app.locals.session` / `app.locals.webSettings` at request time (they are
 * assigned after `registerRoutes` runs).
 *
 * The admin credential lives in the DPAPI-protected `SECRET_ADMIN` blob as the
 * JSON document `{username, hash, salt, iterations}`, byte-compatible with the
 * Python `_store_admin_password` / `set_admin_password`.
 */
import { timingSafeEqual } from 'node:crypto';

import type { Express, Request, Response } from 'express';

import { createTemplating, type Templating } from '../templating';
import type { SessionManager } from '../session';
import { SECRET_ADMIN } from '../../config/secrets';
import { loadEffectiveSettings, publicSettings } from '../../config/service';
import { getSecret, setSecret } from '../../storage/secrets';
import { nowIsoUtc } from '../../storage/time';
import { dpapiAvailable, protect, unprotect } from '../../storage/dpapi';
import {
  PBKDF2_ITERATIONS,
  hashPassword,
  verifyPassword,
} from '../security/password';
import { LoginRateLimiter, clientIp, isLoopback } from '../security/ratelimit';
import {
  ensureAdminUser,
  findWebUser,
  isRole,
  syncAdminCredential,
  verifyWebUser,
} from '../../auth/users';

type SqliteDatabase = import('better-sqlite3').Database;

/** User-facing credential error; maps to HTTP 400 `{error: message}`. */
export class AuthSettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthSettingsError';
  }
}

/** The stored admin credential document (`{username, hash, salt, iterations}`). */
export interface AdminCredential {
  /** Login name; absent when the stored document lacked it. */
  username?: string;
  /** Hex PBKDF2-SHA256 digest. */
  hash: string;
  /** Hex random salt. */
  salt: string;
  /** PBKDF2 iteration count. */
  iterations: number;
}

/** Options accepted by {@link registerAuthRoutes}. */
export interface AuthRouteDeps {
  /** Open SQLite handle (secrets + settings). */
  db: SqliteDatabase;
  /** Optional pre-built templating bundle (defaults to one bound to `appVersion`). */
  templating?: Templating;
  /** Optional shared login rate limiter (defaults to a fresh instance). */
  rateLimiter?: LoginRateLimiter;
  /** `APP_VERSION` for the default templating bundle. */
  appVersion?: string;
}

/** Optional one-time setup token for first-run provisioning over the LAN. */
function setupToken(): string {
  return (process.env['SERVERMONITOR_SETUP_TOKEN'] ?? '').trim();
}

/** Constant-time token comparison (length differences fail first). */
function tokenEquals(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** True when a proxy added client-address headers we cannot verify locally. */
function hasForwardedHeaders(req: Request): boolean {
  return (
    typeof req.headers['x-forwarded-for'] === 'string' ||
    typeof req.headers['x-real-ip'] === 'string' ||
    typeof req.headers['forwarded'] === 'string'
  );
}

/**
 * First-run access: loopback by default; when `SERVERMONITOR_SETUP_TOKEN` is
 * set, a matching token also permits setup from another LAN machine. This
 * prevents a reverse proxy (or any early visitor) from claiming the admin
 * account on a fresh deployment.
 *
 * Without a token we require an unproxied loopback socket. Checking `req.ip`
 * alone is unsafe once `trust proxy` is enabled: a direct client can send
 * `X-Forwarded-For: 127.0.0.1` and make itself look local.
 */
function setupAccessAllowed(req: Request): boolean {
  const expected = setupToken();
  if (expected === '') {
    return (
      isLoopback(req.socket.remoteAddress ?? '') &&
      !hasForwardedHeaders(req)
    );
  }
  const body = (req.body ?? {}) as Record<string, unknown>;
  const queryToken = typeof req.query['token'] === 'string' ? req.query['token'] : '';
  const provided = field(body, 'setup_token') || queryToken;
  return tokenEquals(provided, expected);
}

/** Template context shared by every setup render (carries the hidden token). */
function setupPageContext(extra: Record<string, unknown> = {}): Record<string, unknown> {
  const token = setupToken();
  return token === '' ? extra : { ...extra, setup_token: token };
}

/** Explains how to authorize first-run setup when access is denied. */
function setupDeniedMessage(): string {
  return setupToken() === ''
    ? '首次设置只允许本机访问；远程设置请配置 SERVERMONITOR_SETUP_TOKEN'
    : '首次设置令牌无效';
}

/** Decodes a stored secret blob (DPAPI on Windows, raw bytes elsewhere). */
function decodeSecret(blob: Buffer): Buffer {
  return dpapiAvailable() ? unprotect(blob) : Buffer.from(blob);
}

/** Encodes a secret for storage (DPAPI on Windows, raw bytes elsewhere). */
function encodeSecret(plain: Buffer): Buffer {
  return dpapiAvailable() ? protect(plain) : Buffer.from(plain);
}

/**
 * Reads and validates the stored admin credential.
 *
 * Returns `null` when no credential exists or the blob is malformed, matching
 * `verify_admin`'s "anything unusable simply fails verification" contract.
 */
export function readAdminCredential(db: SqliteDatabase): AdminCredential | null {
  const blob = getSecret(db, SECRET_ADMIN);
  if (!blob || blob.length === 0) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeSecret(blob).toString('utf8'));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const doc = parsed as Record<string, unknown>;
  const hash = doc.hash;
  const salt = doc.salt;
  if (typeof hash !== 'string' || !hash || typeof salt !== 'string' || !salt) {
    return null;
  }
  const rawIterations = doc.iterations;
  const iterations =
    typeof rawIterations === 'number' && Number.isInteger(rawIterations) && rawIterations > 0
      ? rawIterations
      : PBKDF2_ITERATIONS;
  return {
    username: typeof doc.username === 'string' ? doc.username : undefined,
    hash,
    salt,
    iterations,
  };
}

/**
 * Verifies `username` / `password` against the stored credential.
 *
 * Mirrors `AdminMixin.verify_admin`: reject on missing/malformed blob, a
 * username mismatch, or a bad hash; the fallback to the YAML `dashboard.auth`
 * credential in the oracle is intentionally not replicated (the desktop build
 * writes a DPAPI credential on first run).
 */
export function verifyAdminCredential(
  db: SqliteDatabase,
  username: string,
  password: string,
): boolean {
  const credential = readAdminCredential(db);
  if (!credential) {
    return false;
  }
  const storedUser = credential.username ?? 'admin';
  if (String(storedUser) !== String(username)) {
    return false;
  }
  return verifyPassword(password, {
    hash: credential.hash,
    salt: credential.salt,
    iterations: credential.iterations,
  });
}

/** Options for {@link setAdminPassword}. */
export interface SetAdminPasswordOptions {
  /** Current password (required when rotating an existing credential). */
  current?: string | null;
  /** New clear-text password (must be ≥ 8 chars). */
  newPassword: unknown;
  /** Login name to store (defaults to the existing user or `admin`). */
  username?: string | null;
}

/**
 * Creates or rotates the admin credential in `SECRET_ADMIN`.
 *
 * Mirrors `AdminMixin.set_admin_password`'s validation and error
 * messages. The oracle additionally rotates `SECRET_SESSION` and rewrites the
 * `security` section; Task 9 only requires updating `SECRET_ADMIN`, so that
 * extra bookkeeping is omitted here.
 *
 * @throws {AuthSettingsError} when not writable, the new password is too short,
 *   or the supplied current password does not verify.
 */
export function setAdminPassword(
  db: SqliteDatabase,
  options: SetAdminPasswordOptions,
): void {
  if (!dpapiAvailable()) {
    throw new AuthSettingsError('settings are not writable on this platform');
  }
  const newPassword = options.newPassword;
  if (typeof newPassword !== 'string' || newPassword.length < 8) {
    throw new AuthSettingsError('新密码长度至少 8 位');
  }

  const existing = readAdminCredential(db);
  let existingUser: string | undefined;
  if (existing && existing.hash) {
    existingUser = existing.username || 'admin';
    if (!options.current || !verifyAdminCredential(db, existingUser, options.current)) {
      throw new AuthSettingsError('当前密码不正确');
    }
  }

  const targetUser =
    (options.username ? String(options.username) : '')
    || existingUser
    || 'admin';
  const hashed = hashPassword(newPassword);
  const document = {
    username: targetUser,
    hash: hashed.hash,
    salt: hashed.salt,
    iterations: hashed.iterations,
  };
  setSecret(db, SECRET_ADMIN, encodeSecret(Buffer.from(JSON.stringify(document), 'utf8')));
  syncAdminCredential(db, targetUser, hashed);
}

/** Reads a form/body field as a string (empty when absent or not a string). */
function field(body: unknown, name: string): string {
  if (typeof body !== 'object' || body === null) {
    return '';
  }
  const value = (body as Record<string, unknown>)[name];
  return typeof value === 'string' ? value : '';
}

/**
 * Registers the auth routes on `app`.
 *
 * Called from `createWebApp`'s `registerRoutes` hook, so it must read dynamic
 * collaborators (`session`, `webSettings`) from `app.locals` at request time.
 */
export function registerAuthRoutes(app: Express, deps: AuthRouteDeps): void {
  const db = deps.db;
  const templating = deps.templating ?? createTemplating({ appVersion: deps.appVersion });
  const rateLimiter = deps.rateLimiter ?? new LoginRateLimiter();

  const sessionOf = (req: Request): SessionManager =>
    req.app.locals.session as SessionManager;

  const authEnabled = (req: Request): boolean => {
    const settings = req.app.locals.webSettings as { authEnabled?: boolean } | undefined;
    return settings?.authEnabled !== false;
  };

  const setupRequired = (): boolean => publicSettings(db).setup_required === true;

  type AuthenticatedSession = {
    username: string;
    role: 'admin' | 'operator' | 'viewer';
    user_id?: number;
    member_id?: number | null;
    scope?: 'all' | 'self';
    session_version?: number;
  };

  /** Verifies a platform account (or the legacy single-admin credential). */
  const authenticate = (username: string, password: string): AuthenticatedSession | null => {
    const webUser = findWebUser(db, username);
    if (webUser) {
      // A disabled row wins over the legacy fallback: disabling an account
      // must actually lock it out.
      const verified = verifyWebUser(db, username, password);
      if (!verified) return null;
      return {
        username: verified.username,
        role: verified.role,
        user_id: verified.id,
        member_id: verified.member_id,
        scope: verified.role === 'viewer' ? 'self' : verified.scope,
        session_version: verified.session_version,
      };
    }
    return verifyAdminCredential(db, username, password)
      ? { username, role: 'admin' }
      : null;
  };

  /** Starts a signed session and records the last login time. */
  const startSession = (
    req: Request,
    res: Response,
    authenticated: AuthenticatedSession,
  ): void => {
    if (authenticated.user_id !== undefined) {
      db.prepare('UPDATE web_users SET last_login_at = ? WHERE id = ?')
        .run(nowIsoUtc(), authenticated.user_id);
    }
    sessionOf(req).setSession(res, { logged_in: true, ...authenticated });
  };

  // Mirror an existing single-admin credential into `web_users` once, so role
  // checks and account management work on upgraded installations.
  ensureAdminUser(db, readAdminCredential(db));

  // --- GET /setup ---------------------------------------------------------
  const setupGet = (req: Request, res: Response): void => {
    if (!setupAccessAllowed(req)) {
      templating.renderPage(res, 'setup.html', { error: setupDeniedMessage() }, 403);
      return;
    }
    if (!setupRequired()) {
      res.redirect('/login');
      return;
    }
    templating.renderPage(res, 'setup.html', setupPageContext());
  };

  // --- POST /setup --------------------------------------------------------
  const setupPost = (req: Request, res: Response): void => {
    if (!setupAccessAllowed(req)) {
      templating.renderPage(res, 'setup.html', { error: setupDeniedMessage() }, 403);
      return;
    }
    const body = req.body ?? {};
    const username = field(body, 'username').trim() || 'admin';
    const password = field(body, 'password');
    const confirm = field(body, 'confirm');

    let error: string | null = null;
    if (password.length < 8) {
      error = '密码长度至少 8 位';
    } else if (password !== confirm) {
      error = '两次输入的密码不一致';
    }
    if (error !== null) {
      templating.renderPage(res, 'setup.html', setupPageContext({ error, username }), 400);
      return;
    }

    try {
      setAdminPassword(db, { current: null, newPassword: password, username });
    } catch (err) {
      if (err instanceof AuthSettingsError) {
        templating.renderPage(
          res,
          'setup.html',
          setupPageContext({ error: err.message, username }),
          400,
        );
        return;
      }
      throw err;
    }
    res.redirect('/login');
  };

  // --- GET /api/setup/status ---------------------------------------------
  const setupStatus = (_req: Request, res: Response): void => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      setup_required: setupRequired(),
      setup_token_required: setupToken() !== '',
    });
  };

  // --- POST /api/setup ----------------------------------------------------
  const setupJson = (req: Request, res: Response): void => {
    if (!setupAccessAllowed(req)) {
      res.status(403).json({ error: 'setup_denied', message: setupDeniedMessage() });
      return;
    }
    if (!setupRequired()) {
      res.status(409).json({ error: 'already_initialized' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const username = field(body, 'username').trim() || 'admin';
    const password = field(body, 'password');
    const confirmField = typeof body['confirm'] === 'string' ? body['confirm'] : password;
    if (password.length < 8) {
      res.status(400).json({ error: 'weak_password', message: '密码长度至少 8 位' });
      return;
    }
    if (password !== confirmField) {
      res.status(400).json({ error: 'password_mismatch', message: '两次输入的密码不一致' });
      return;
    }
    try {
      setAdminPassword(db, { current: null, newPassword: password, username });
    } catch (err) {
      if (err instanceof AuthSettingsError) {
        res.status(400).json({ error: 'invalid_setup', message: err.message });
        return;
      }
      throw err;
    }
    res.status(201).json({ ok: true, username });
  };

  // --- GET /login ---------------------------------------------------------
  const loginGet = (req: Request, res: Response): void => {
    const session = sessionOf(req);
    if (session.getSession(req)?.logged_in === true) {
      res.redirect('/');
      return;
    }
    templating.renderPage(res, 'login.html', {});
  };

  // --- POST /login --------------------------------------------------------
  const loginPost = (req: Request, res: Response): void => {
    const ip = clientIp(req);
    if (rateLimiter.isLimited(ip)) {
      templating.renderPage(res, 'login.html', { error: '尝试过于频繁，请稍后再试' }, 429);
      return;
    }

    const body = req.body ?? {};
    const username = field(body, 'username');
    const password = field(body, 'password');

    const authenticated = authEnabled(req) ? authenticate(username, password) : null;
    if (authenticated) {
      rateLimiter.clear(ip);
      startSession(req, res, authenticated);
      res.redirect('/');
      return;
    }

    rateLimiter.recordFailure(ip);
    templating.renderPage(res, 'login.html', { error: '用户名或密码错误' }, 401);
  };

  // --- POST /api/auth/login (JSON for the native client) -------------------
  const loginJson = (req: Request, res: Response): void => {
    const ip = clientIp(req);
    if (rateLimiter.isLimited(ip)) {
      res.status(429).json({ error: 'too_many_attempts', message: '尝试过于频繁，请稍后再试' });
      return;
    }

    const body = req.body ?? {};
    const username = field(body, 'username');
    const password = field(body, 'password');
    const authenticated = authEnabled(req) ? authenticate(username, password) : null;
    if (!authenticated) {
      rateLimiter.recordFailure(ip);
      res.status(401).json({ error: 'invalid_credentials', message: '用户名或密码错误' });
      return;
    }

    rateLimiter.clear(ip);
    startSession(req, res, authenticated);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, username: authenticated.username, role: authenticated.role });
  };

  // --- POST /logout -------------------------------------------------------
  const logoutPost = (req: Request, res: Response): void => {
    sessionOf(req).clearSession(res);
    res.redirect('/login');
  };

  const logoutJson = (req: Request, res: Response): void => {
    sessionOf(req).clearSession(res);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true });
  };

  // --- POST /api/settings/password (change password) -----------------------
  const changePassword = (req: Request, res: Response): void => {
    if (!publicSettings(db).writable) {
      res.status(409).json({ error: 'settings_not_writable' });
      return;
    }
    const body: unknown = req.body;
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      res.status(400).json({ error: 'invalid_payload' });
      return;
    }
    const record = body as Record<string, unknown>;
    const current = record['current_password'];
    const newPassword = record['new_password'];
    const newUsername = record['new_username'];
    try {
      setAdminPassword(db, {
        current: typeof current === 'string' ? current : undefined,
        newPassword,
        username: typeof newUsername === 'string' ? newUsername : undefined,
      });
    } catch (err) {
      if (err instanceof AuthSettingsError) {
        res.status(400).json({ error: err.message });
        return;
      }
      throw err;
    }
    res.json({ ok: true });
  };

  // --- GET /api/auth/me ---------------------------------------------------
  /**
   * Identity probe for the native desktop renderer.
   *
   * The Electron client draws its own home screen instead of scraping an HTML
   * page, so it needs the signed-in role, data scope and the session CSRF token
   * (the same value the rendered pages expose through their `<meta>` tag).
   */
  const sessionInfo = (req: Request, res: Response): void => {
    const session = sessionOf(req);
    const data = session.getSession(req);
    const enabled = authEnabled(req);
    // With dashboard auth disabled the console is the legacy single-admin
    // local install: every request is treated as admin, so the native client
    // must not be parked on a login screen it can never satisfy.
    if (data?.logged_in !== true && enabled) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    const role = isRole(data?.role) ? data.role : 'admin';
    const scope = data?.scope === 'self' || role === 'viewer' ? 'self' : 'all';
    const monitoring = loadEffectiveSettings(db)['monitoring'] ?? {};
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      logged_in: true,
      username: typeof data?.username === 'string' ? data.username : 'admin',
      role,
      scope,
      member_id: typeof data?.member_id === 'number' ? data.member_id : null,
      view_mode: monitoring['mode'] === 'user' ? 'user' : 'admin',
      csrf_token: session.getCsrfToken(req, res),
    });
  };

  app.get('/setup', setupGet);
  app.post('/setup', setupPost);
  app.get('/login', loginGet);
  app.post('/login', loginPost);
  app.post('/logout', logoutPost);
  app.get('/api/setup/status', setupStatus);
  app.post('/api/setup', setupJson);
  app.post('/api/auth/login', loginJson);
  app.post('/api/auth/logout', logoutJson);
  app.get('/api/auth/me', sessionInfo);
  app.post('/api/settings/password', changePassword);
}
