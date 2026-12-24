/**
 * Authentication gate — step ③ of the `before_request` chain.
 *
 * Mirrors `_require_login` step 3: when dashboard auth is enabled and the
 * session is not logged in,
 *   - `/api/*` -> `401 {error:"unauthorized"}`
 *   - pages    -> `302 Location: /login`
 *
 * `/login`, `/setup`, `/static/*` and the JSON auth/setup endpoints stay
 * reachable so both the legacy pages and the native client can bootstrap.
 * When auth is disabled the gate is a no-op (the oracle's legacy mode).
 */
import type { RequestHandler } from 'express';

import type { SessionData, SessionManager } from '../session';
import { apiTokenPrincipal } from './api-token';
import { isApiRequest, isStaticRequest } from './paths';

export interface AuthOptions {
  /** Whether dashboard authentication is enabled (`dashboard.auth.enabled`). */
  enabled: boolean;
  /** Optional live-account check; false clears the cookie and forces re-login. */
  validateSession?: (session: SessionData) => boolean;
}

/** Paths that must remain reachable before login. */
export const AUTH_EXEMPT_PATHS: readonly string[] = [
  '/login',
  '/setup',
  '/metrics',
  '/mcp',
  '/api/auth/login',
  '/api/auth/logout',
  '/api/setup',
  '/api/setup/status',
  '/api/version',
  '/api/registration',
  '/api/registration/status',
];

/** Builds the auth middleware bound to one session manager. */
export function auth(session: SessionManager, options: AuthOptions): RequestHandler {
  const exempt = new Set(AUTH_EXEMPT_PATHS);
  return (req, res, next) => {
    if (!options.enabled) {
      return next();
    }
    const path = req.path;
    if (exempt.has(path) || isStaticRequest(path)) {
      return next();
    }
    if (apiTokenPrincipal(req)) {
      return next();
    }
    const data = session.getSession(req);
    if (data?.logged_in !== true) {
      if (isApiRequest(path)) {
        return res.status(401).json({ error: 'unauthorized' });
      }
      return res.redirect('/login');
    }
    if (options.validateSession && !options.validateSession(data)) {
      session.clearSession(res);
      if (isApiRequest(path)) {
        return res.status(401).json({ error: 'session_revoked' });
      }
      return res.redirect('/login');
    }
    return next();
  };
}
