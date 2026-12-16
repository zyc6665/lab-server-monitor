/**
 * Invite-code self-registration.
 *
 * An administrator enables registration by setting an invite code in the fleet
 * settings (`app_settings` section `registration`). Anyone with the code can
 * then create their own account from the client login screen and immediately
 * gets a `viewer` / `scope=self` account (only sees their own linked hosts). No
 * per-user approval queue is needed.
 *
 * Public (must stay reachable before login):
 *   GET  /api/registration/status   -> { enabled }
 *   POST /api/registration          -> create member + web user
 *
 * Admin only (under the `/api/settings` prefix the role gate enforces):
 *   GET  /api/settings/registration
 *   PUT  /api/settings/registration
 */
import { timingSafeEqual } from 'node:crypto';
import type { Express, Request, Response } from 'express';

import { WebUsersError, createWebUser } from '../../auth/users';
import { createMember, reconcileMemberLinks } from '../../storage/members';
import { loadAppSettings, saveAppSettings } from '../../storage/settings';

type SqliteDatabase = import('better-sqlite3').Database;

const SECTION = 'registration';

/** Effective registration configuration (code trimmed; disabled when blank). */
export interface RegistrationConfig {
  enabled: boolean;
  code: string;
}

function readConfig(db: SqliteDatabase): RegistrationConfig {
  const raw = loadAppSettings(db)[SECTION] ?? {};
  const code = typeof raw['code'] === 'string' ? raw['code'].trim() : '';
  return { enabled: raw['enabled'] === true && code !== '', code };
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Per-IP sliding-window limiter for the public registration endpoint. */
const WINDOW_MS = 60_000;
const MAX_ATTEMPTS = 10;
const attempts = new Map<string, number[]>();

function allowed(ip: string): boolean {
  const now = Date.now();
  const recent = (attempts.get(ip) ?? []).filter((t) => now - t < WINDOW_MS);
  if (recent.length >= MAX_ATTEMPTS) {
    attempts.set(ip, recent);
    return false;
  }
  recent.push(now);
  attempts.set(ip, recent);
  return true;
}

export interface RegistrationRouteDeps {
  db: SqliteDatabase;
  appVersion?: string;
}

export function registerRegistrationRoutes(app: Express, deps: RegistrationRouteDeps): void {
  const db = deps.db;

  app.get('/api/registration/status', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ enabled: readConfig(db).enabled });
  });

  app.post('/api/registration', (req: Request, res: Response) => {
    const config = readConfig(db);
    if (!config.enabled) {
      res.status(403).json({ error: 'registration_closed', message: '当前未开放自助注册' });
      return;
    }
    const ip = req.socket?.remoteAddress ?? req.ip ?? '';
    if (!allowed(ip)) {
      res.status(429).json({ error: 'rate_limited', message: '请求过于频繁，请稍后再试' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const code = typeof body['code'] === 'string' ? body['code'].trim() : '';
    if (code === '' || !safeEqual(code, config.code)) {
      res.status(401).json({ error: 'invalid_code', message: '邀请码不正确' });
      return;
    }
    const username = typeof body['username'] === 'string' ? body['username'].trim() : '';
    const displayName = (typeof body['display_name'] === 'string' && body['display_name'].trim()) || username;
    try {
      const user = db.transaction(() => {
        const member = createMember(db, {
          displayName,
          email: body['email'],
          studentId: body['student_id'],
        });
        const created = createWebUser(db, {
          username: body['username'],
          password: body['password'],
          role: 'viewer',
          memberId: member.id,
          scope: 'self',
          mustChangePassword: false,
        });
        reconcileMemberLinks(db);
        return created;
      })();
      res.status(201).json({ ok: true, username: user.username });
    } catch (error) {
      if (error instanceof WebUsersError) {
        const status = error.code === 'duplicate_username' ? 409 : 400;
        res.status(status).json({ error: error.code, message: error.message });
        return;
      }
      throw error;
    }
  });

  app.get('/api/settings/registration', (_req: Request, res: Response) => {
    const config = readConfig(db);
    res.json({ enabled: config.enabled, code: config.code });
  });

  app.put('/api/settings/registration', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const enabled = body['enabled'] === true;
    const code = typeof body['code'] === 'string' ? body['code'].trim() : '';
    if (enabled && code === '') {
      res.status(400).json({ error: 'missing_code', message: '开启注册需要设置邀请码' });
      return;
    }
    saveAppSettings(db, SECTION, { enabled, code });
    res.json({ ok: true, enabled, code });
  });
}
