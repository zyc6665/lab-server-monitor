/**
 * Express application factory for the desktop rewrite web layer.
 *
 * Mirrors the Flask `create_app` + `before_request` architecture of the Python
 * oracle (`servermanage/web/__init__.py` and
 * `servermanage/web/routes/_core.py::_require_request`), but in Express:
 *
 *   request -> body parser -> ①setup -> ②csrf -> ③auth -> ④usermode
 *           -> routes (registerRoutes) -> 404 -> error handler
 *
 * Configuration is derived from the injected database (settings + secrets), so
 * the same `db` used by the rest of the backend drives session lifetime, auth
 * enabled, first-run setup state and the active view mode.
 */
import { assetPath } from '../assets';
import compression from 'compression';
import express, { type Express, type RequestHandler } from 'express';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { SCHEMA_VERSION } from '../storage/schema';

import type { AppConfig } from '../config/config';
import { loadEffectiveSettings, publicSettings } from '../config/service';
import { DEFAULT_SESSION_LIFETIME_HOURS, SessionManager, resolveSessionSecret } from './session';
import { setupGuard } from './middleware/setup-guard';
import { apiTokenAuth } from './middleware/api-token';
import { csrf } from './middleware/csrf';
import { securityHeaders } from './middleware/security-headers';
import { auth } from './middleware/auth';
import { isApiRequest } from './middleware/paths';
import { validateSessionUser } from '../auth/session';
import { registerOpsMiddleware } from './ops-middleware';
import { usermode, type ViewMode } from './middleware/usermode';
import { roleGate, scopeGate } from './middleware/authorize';
import { errorHandler, notFoundHandler, type ErrorLogger } from './middleware/errors';

type SqliteDatabase = import('better-sqlite3').Database;

/** Parse a boolean environment switch (`1/true/yes/on`, case-insensitive). */
function parseEnvFlag(value: string | undefined): boolean {
  const normalized = (value ?? '').trim().toLowerCase();
  return (
    normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on'
  );
}

/** Optional collaborators supplied by the caller / tests. */
export interface WebServices {
  /** Server-side error sink (defaults to no logging). */
  logger?: ErrorLogger;
}

/** Options accepted by {@link createWebApp}. */
export interface CreateWebAppOptions {
  /** Open SQLite handle (settings + secrets + session secret store). */
  db: SqliteDatabase;
  /** Resolved runtime config (only `appVersion` is read here). */
  config: AppConfig;
  /** Optional services (logger). */
  services?: WebServices;
  /** Route registration hook; called after the gate chain is installed. */
  registerRoutes?: (app: Express) => void;
  /** Static root override (defaults to `servermanage/web/static`). */
  staticDir?: string;
  /** Disable the static mount (tests that do not need it). */
  mountStatic?: boolean;
  /** Disable response compression (tests that assert raw bodies). */
  disableCompression?: boolean;
  /**
   * Pure API mode: only `/healthz`, `/readyz`, `/metrics` and `/api/*` are
   * reachable. Every browser page and static asset returns a JSON 404.
   * Defaults to `SERVERMONITOR_API_ONLY` when the option is omitted.
   */
  apiOnly?: boolean;
}

/** Values resolved from the DB that drive the gate chain. */
export interface ResolvedWebSettings {
  setupRequired: boolean;
  authEnabled: boolean;
  sessionLifetimeHours: number;
  mode: ViewMode | string;
}

/** Reads the gate-relevant settings from the injected database. */
export function resolveWebSettings(db: SqliteDatabase): ResolvedWebSettings {
  const pub = publicSettings(db);
  const settings = loadEffectiveSettings(db);

  const dashboard = settings.dashboard ?? {};
  const authSection = (dashboard.auth ?? {}) as Record<string, unknown>;
  const monitoring = settings.monitoring ?? {};

  const rawLifetime = Number(dashboard.session_lifetime_hours);
  const sessionLifetimeHours = Number.isFinite(rawLifetime) && rawLifetime > 0
    ? rawLifetime
    : DEFAULT_SESSION_LIFETIME_HOURS;

  const rawMode = monitoring.mode;

  return {
    setupRequired: pub.setup_required === true,
    authEnabled: authSection.enabled !== false,
    sessionLifetimeHours,
    mode: rawMode === 'user' ? 'user' : 'admin',
  };
}

/** Default location of the read-only static assets reused from the oracle. */
function defaultStaticDir(): string {
  return assetPath('web', 'static');
}

/**
 * Builds the fully wired Express application.
 *
 * The returned app has no listening socket; the caller owns `app.listen`.
 */
export function createWebApp(options: CreateWebAppOptions): Express {
  const { db, config, services, registerRoutes } = options;
  const resolved = resolveWebSettings(db);
  const secureCookie = parseEnvFlag(process.env['SERVERMONITOR_COOKIE_SECURE']);
  const apiOnly = options.apiOnly ?? parseEnvFlag(process.env['SERVERMONITOR_API_ONLY']);

  const session = new SessionManager({
    secret: resolveSessionSecret(db),
    lifetimeHours: resolved.sessionLifetimeHours,
    secure: secureCookie,
  });

  const app = express();
  app.disable('x-powered-by');

  // Baseline security headers on every response (health, API, static, pages).
  // Applied before any route so nothing can be registered ahead of it.
  app.use(securityHeaders());

  // Opt-in only: trusting forwarded headers is unsafe unless a known reverse
  // proxy (normally `loopback`) fronts the server. Internal LAN deployments
  // that expose the port directly must leave this unset.
  const trustProxy = process.env['SERVERMONITOR_TRUST_PROXY']?.trim();
  if (trustProxy && trustProxy !== '0' && trustProxy.toLowerCase() !== 'false') {
    app.set(
      'trust proxy',
      trustProxy === '1' || trustProxy.toLowerCase() === 'true' ? true : trustProxy,
    );
  }

  // Unauthenticated liveness probe for containers/systemd. Registered before
  // every gate (setup/CSRF/auth) so it works during first-run too, and kept
  // deliberately minimal to avoid leaking host/task data.
  app.get('/healthz', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  // Public capability probe used by the native client before login. It stays
  // available during first-run setup so an outdated client can explain that it
  // needs a newer server instead of showing a generic login failure.
  app.get('/api/version', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      name: 'servermonitor',
      version: config?.appVersion ?? '0.0.0',
      api_only: apiOnly,
    });
  });

  // Readiness is deliberately separate from liveness: a container/systemd
  // unit must be restarted when the database or its directory is unusable,
  // while `/healthz` should only show that the process is alive.
  app.get('/readyz', (_req, res) => {
    const checks: Record<string, string> = {};
    let ready = true;
    try {
      db.prepare('SELECT 1').get();
      checks['db'] = 'ok';
    } catch {
      checks['db'] = 'error';
      ready = false;
    }
    try {
      const version = Number(db.pragma('user_version', { simple: true }));
      checks['schema'] = version === SCHEMA_VERSION ? 'ok' : `expected ${SCHEMA_VERSION}, got ${version}`;
      if (version !== SCHEMA_VERSION) ready = false;
    } catch {
      checks['schema'] = 'error';
      ready = false;
    }
    try {
      const names = ['app_settings', 'web_users', 'host_metrics_history', 'alerts'];
      const found = db
        .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name IN (${names.map(() => '?').join(',')})`)
        .all(...names) as Array<{ name: string }>;
      const missing = names.filter((name) => !found.some((row) => row.name === name));
      checks['tables'] = missing.length === 0 ? 'ok' : `missing ${missing.join(',')}`;
      if (missing.length > 0) ready = false;
    } catch {
      checks['tables'] = 'error';
      ready = false;
    }
    const dbName = (db as { name?: string }).name;
    if (dbName && dbName !== ':memory:') {
      try {
        fs.accessSync(path.dirname(dbName), fs.constants.W_OK);
        checks['dataDir'] = 'ok';
      } catch {
        checks['dataDir'] = 'error';
        ready = false;
      }
    }
    res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'not_ready', checks });
  });

  // Pure API deployments have no browser UI at all. This guard runs before the
  // setup/auth gates so a browser request can never be redirected into a login
  // or setup page that does not exist. Health, metrics and API stay available.
  if (apiOnly) {
    app.use((req, res, next) => {
      if (
        isApiRequest(req.path)
        || req.path === '/mcp'
        || req.path === '/healthz'
        || req.path === '/readyz'
        || req.path === '/metrics'
      ) {
        return next();
      }
      res.status(404).json({ error: 'not_found' });
    });
  }

  // Body parsing must precede CSRF (it reads the `_csrf` form field).
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));

  if (!options.disableCompression) {
    app.use(compression({ threshold: 1024 }));
  }

  // Operational middleware: coarse rate limit, request audit, slow-request log.
  registerOpsMiddleware(app, {
    db,
    config: config ?? ({ logDir: '' } as AppConfig),
    disableRateLimit: process.env.SERVERMONITOR_DISABLE_RATELIMIT === '1',
  });

  // ① setup -> ② csrf -> ③ auth -> ④ usermode
  // Re-read the setup state per request so a freshly created admin credential
  // unblocks the same app instance (the Python oracle reads it dynamically too).
  app.use(setupGuard({ required: () => publicSettings(db).setup_required === true }));
  // API tokens are stateless and read-only; resolve them before CSRF so a
  // bearer token never needs a session cookie or CSRF header.
  app.use(apiTokenAuth(db));
  app.use(csrf(session));
  app.use(auth(session, {
    enabled: resolved.authEnabled,
    validateSession: (data) => validateSessionUser(db, data),
  }));
  app.use(usermode({ mode: resolved.mode }));
  // Scope first: a self member hitting an admin page is redirected to /my,
  // while a fleet-wide viewer still hits the role gate below.
  app.use(scopeGate());
  app.use(roleGate(db, { mode: resolved.mode }));

  // Read-only static assets (reused from the Flask app). API-only mode never
  // needs them because no page is rendered.
  if (!apiOnly && options.mountStatic !== false) {
    app.use('/static', express.static(options.staticDir ?? defaultStaticDir(), {
      fallthrough: true,
      maxAge: '1y',
      immutable: true,
      setHeaders: (res) => {
        // Versioned asset URLs (`?v=<app version>`) are safe to cache forever;
        // unversioned requests must revalidate so an upgrade is picked up.
        if (!res.req?.query?.['v']) {
          res.setHeader('Cache-Control', 'no-cache');
        }
      },
    }));
  }

  // Route injection point for downstream tasks.
  if (registerRoutes) {
    registerRoutes(app);
  } else {
    const version = config?.appVersion ?? '0.0.0';
    const health: RequestHandler = (_req, res) => {
      res.status(200).json({ status: 'ok', version });
    };
    app.get('/api/system/health', health);
  }

  app.use(notFoundHandler());
  app.use(errorHandler({ logger: services?.logger }));

  // Expose collaborators for later tasks / tests.
  app.locals.session = session;
  app.locals.webSettings = resolved;

  return app;
}

/**
 * Public factory name used by the plan / downstream tasks.
 *
 * Alias of {@link createWebApp} (`createWebApp` is the descriptive internal
 * name; `createApp` is the interface the plan and route tasks import).
 */
export const createApp = createWebApp;
