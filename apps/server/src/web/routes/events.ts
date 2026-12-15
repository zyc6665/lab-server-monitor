/**
 * Authenticated SSE stream (`GET /api/events`).
 *
 * The route is intentionally thin: authentication / user-mode / scope gates
 * run before it, and {@link EventBus} owns fan-out and heartbeats. Events are
 * hints for the UI (task/collection progress); durable state remains in the
 * task, alert and collection tables.
 */
import type { Express, Request } from 'express';
import { validateSessionUser } from '../../auth/session';
import { visibleSample, type LiveSample } from '../../runtime/telemetry';
import { requestHostScope } from '../host-scope';
import { getMemberAccountMap } from '../../storage/members';
import type { SessionManager } from '../session';

import type { EventBus } from '../../runtime/event-bus';
import { ENDPOINTS } from './registry';

export interface EventsRouteDeps {
  bus: EventBus;
  db?: import('better-sqlite3').Database;
}

export function registerEventsRoutes(app: Express, deps: EventsRouteDeps): void {
  const { db, bus } = deps;
  const scopeFor = (req: Request) => {
    if (!db) return undefined;
    const scope = requestHostScope(db, req);
    if (!scope.all) return scope.accountsByHost;
    if (req.path.startsWith('/api/my/')) {
      const sessions = app.locals.session as SessionManager | undefined;
      const member = Number(req.apiToken?.member_id ?? sessions?.getSession(req)?.member_id);
      return member > 0 ? getMemberAccountMap(db, member) : new Map<string, Set<string>>();
    }
    return undefined;
  };
  app.get([ENDPOINTS.api_telemetry, ENDPOINTS.api_my_telemetry], (req, res) => {
    const accounts = scopeFor(req);
    const now = Date.now();
    const latest = bus.live.latest(now).map(point => visibleSample(point, accounts)).filter(point => point !== null);
    const host = typeof req.query.host === 'string' ? req.query.host : latest[0]?.host;
    const history = host && latest.some(point => point.host === host)
      ? bus.live.history(host, now).slice(0, -1).map(point => visibleSample(point, accounts)).filter(point => point !== null) : [];
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ samples: [...history, ...latest], now });
  });
  app.get([ENDPOINTS.api_events, ENDPOINTS.api_my_events], (req, res) => {
    if (deps.bus.full) {
      res.status(503).json({ error: 'too_many_event_clients' });
      return;
    }
    const personal = req.path === ENDPOINTS.api_my_events;
    const live = personal || req.query.live === '1';
    if (live && req.apiToken) {
      res.status(403).json({ error: 'session_required' });
      return;
    }
    const sessions = app.locals.session as SessionManager | undefined;
    const initial = scopeFor(req);
    const signature = (accounts?: Map<string, Set<string>>) => accounts && JSON.stringify(
      [...accounts].map(([host, users]) => [host, [...users].sort()]).sort());
    const expected = signature(initial);
    const unsubscribe = bus.subscribe(res, live ? event => {
      if (db && sessions) {
        const current = sessions.getSession(req);
        if (!current?.logged_in || !validateSessionUser(db, current)) throw new Error('Session ended');
      }
      if (event.type !== 'telemetry') return personal || initial ? null : event;
      const accounts = scopeFor(req);
      if (signature(accounts) !== expected) throw new Error('Visibility changed');
      const sample = visibleSample(event.sample as LiveSample, accounts);
      return sample ? { type: 'telemetry', sample, now: Date.now() } : null;
    } : undefined);
    req.on('close', unsubscribe);
  });
}
