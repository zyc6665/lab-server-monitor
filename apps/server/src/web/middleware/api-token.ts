/**
 * Read-only bearer-token authentication for automation clients.
 *
 * Tokens are checked before CSRF/auth. A valid token attaches a principal to
 * the request; unsafe methods are rejected so a leaked read token cannot
 * mutate the fleet. Browser sessions continue to use the signed cookie.
 */
import type { RequestHandler } from 'express';

import { verifyApiToken, type VerifiedApiToken } from '../../storage/api-tokens';
import { isApiRequest } from './paths';

type SqliteDatabase = import('better-sqlite3').Database;

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      apiToken?: VerifiedApiToken;
    }
  }
}

export interface ApiTokenRequest {
  apiToken?: VerifiedApiToken;
}

function headerValue(value: string | string[] | undefined): string | null {
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  if (Array.isArray(value)) {
    const first = value.find((item) => typeof item === 'string' && item.trim() !== '');
    return typeof first === 'string' ? first.trim() : null;
  }
  return null;
}

/** The raw bearer token, if the request presents one. */
export function presentedApiToken(req: {
  headers: Record<string, string | string[] | undefined>;
}): string | null {
  const authorization = headerValue(req.headers['authorization']);
  if (authorization) {
    const match = /^Bearer\s+(.+)$/i.exec(authorization);
    if (match) return match[1].trim();
    return authorization;
  }
  return headerValue(req.headers['x-api-token']);
}

export function apiTokenPrincipal(req: { apiToken?: VerifiedApiToken }): VerifiedApiToken | null {
  return req.apiToken ?? null;
}

export function apiTokenAuth(db: SqliteDatabase): RequestHandler {
  return (req, res, next) => {
    // MCP enforces its own mandatory bearer-token auth + per-tool role gate;
    // keep the global middleware strictly read-only for every other route.
    if (req.path === '/mcp') return next();
    const token = presentedApiToken(req);
    if (!token) return next();
    const method = req.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      return res.status(403).json({ error: 'read_only_token', message: 'API 令牌只允许只读请求' });
    }
    const principal = verifyApiToken(db, token);
    if (!principal) {
      if (isApiRequest(req.path)) {
        return res.status(401).json({ error: 'invalid_api_token' });
      }
      return res.status(401).type('text/plain').send('API 令牌无效或已过期');
    }
    req.apiToken = principal;
    return next();
  };
}
