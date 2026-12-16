/**
 * Authenticated SSE stream (`GET /api/events`).
 *
 * The route is intentionally thin: authentication / user-mode / scope gates
 * run before it, and {@link EventBus} owns fan-out and heartbeats. Events are
 * hints for the UI (task/collection progress); durable state remains in the
 * task, alert and collection tables.
 *
 * Telemetry events and the snapshot endpoint share one authorization projection
 * ({@link projectSample}) so a snapshot refresh and the SSE stream can never
 * disagree, and so a personal feed never carries another member's jobs.
 */
import type { Express, Request } from 'express';
import { validateSessionUser } from '../../auth/session';
import { projectSample, type LiveJob, type LiveSample, type SampleAccess } from '../../runtime/telemetry';
import { requestHostScope } from '../host-scope';
import { getMemberAccountMap } from '../../storage/members';
import { getContainerSnapshot } from '../../runtime/container-catalog';
import { getOwnershipIndex, resolveJobOwner, type HostOwnership } from '../../runtime/job-owner';
import type { SessionManager } from '../session';

import type { EventBus } from '../../runtime/event-bus';
import { ENDPOINTS } from './registry';

export interface EventsRouteDeps {
  bus: EventBus;
  db?: import('better-sqlite3').Database;
}

/** Roles understood by the RBAC layer (legacy cookies fall back to admin). */
type ViewerRole = 'admin' | 'operator' | 'viewer';

function validMemberId(value: unknown): number | undefined {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : undefined;
}

export function registerEventsRoutes(app: Express, deps: EventsRouteDeps): void {
  const { db, bus } = deps;

  const sessionOf = (): SessionManager | undefined =>
    app.locals.session as SessionManager | undefined;

  const roleOf = (req: Request): ViewerRole => {
    const tokenRole = req.apiToken?.role;
    if (tokenRole === 'admin' || tokenRole === 'operator' || tokenRole === 'viewer') return tokenRole;
    const role = sessionOf()?.getSession(req)?.role;
    if (role === 'admin' || role === 'operator' || role === 'viewer') return role;
    return 'admin';
  };

  /**
   * Owner resolver memoized per host for one request/event. The shared
   * {@link getOwnershipIndex} caches per host and invalidates on DB writes, so
   * this is never a per-PID or per-viewer query storm.
   */
  const makeOwner = (): ((host: string, job: LiveJob, sampleInstance?: string) => ReturnType<typeof resolveJobOwner>) => {
    if (!db) return () => ({ source: 'unknown' });
    const database = db;
    const cache = new Map<string, HostOwnership>();
    return (host, job, sampleInstance) => {
      // Use the machine instance the *sample itself* reported — never another
      // instance of the same host (a stale frame surviving a host rebuild). When
      // the live catalog names a different instance we refuse to attribute that
      // sample's containers instead of borrowing the new instance's bindings.
      const sample = typeof sampleInstance === 'string' ? sampleInstance.trim() : '';
      const catalog = getContainerSnapshot(host)?.instance ?? '';
      const instance = sample === '' || (catalog !== '' && sample !== catalog) ? '' : sample;
      const key = `${host}\u0000${instance}`;
      let ownership = cache.get(key);
      if (!ownership) {
        ownership = getOwnershipIndex(database).ownership(host, instance);
        cache.set(key, ownership);
      }
      return resolveJobOwner(job, ownership);
    };
  };

  /** Build the viewer's authorization profile for one request. */
  const accessFor = (req: Request): SampleAccess => {
    const personal = req.path.startsWith('/api/my/');
    if (!db) {
      return personal
        ? { role: 'member', accounts: new Map(), owner: makeOwner() }
        : { role: 'admin', owner: makeOwner() };
    }
    const scope = requestHostScope(db, req);
    const role = roleOf(req);
    const owner = makeOwner();
    // Fleet-wide admin/operator views (not the personal feed).
    if (!personal && role !== 'viewer' && scope.all) {
      return role === 'operator' ? { role: 'observer', owner } : { role: 'admin', owner };
    }
    const tokenMember = validMemberId(req.apiToken?.member_id);
    const sessionMember = validMemberId(sessionOf()?.getSession(req)?.member_id);
    const memberId = personal
      ? (tokenMember ?? sessionMember)
      : (scope.memberId ?? undefined);
    // requestHostScope already loaded linked accounts for a self-scoped viewer;
    // reuse them so a personal feed does not double-query per event.
    const accounts = !scope.all
      ? scope.accountsByHost
      : memberId ? getMemberAccountMap(db, memberId) : new Map<string, Set<string>>();
    return { role: 'member', accounts, memberId, owner };
  };

  const signature = (access: SampleAccess): string => access.role === 'member' && access.accounts
    ? JSON.stringify([...access.accounts].map(([host, users]) => [host, [...users].sort()]).sort())
    : access.role;

  app.get([ENDPOINTS.api_telemetry, ENDPOINTS.api_my_telemetry], (req, res) => {
    const access = accessFor(req);
    const now = Date.now();
    const visible = (point: LiveSample): LiveSample | null => projectSample(point, access);
    const latest = bus.live.latest(now).map(visible).filter((point): point is LiveSample => point !== null);
    const host = typeof req.query.host === 'string' ? req.query.host : latest[0]?.host;
    const history = host && latest.some(point => point.host === host)
      ? bus.live.history(host, now).slice(0, -1).map(visible)
        .filter((point): point is LiveSample => point !== null) : [];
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
    const sessions = sessionOf();
    const fleetRole = roleOf(req);
    const initial = accessFor(req);
    const expected = signature(initial);
    const unsubscribe = bus.subscribe(res, live ? event => {
      if (db && sessions) {
        const current = sessions.getSession(req);
        if (!current?.logged_in || !validateSessionUser(db, current)) throw new Error('Session ended');
      }
      if (event.type !== 'telemetry') {
        // Operators still receive fleet task/collection/alert hints.
        return (fleetRole === 'admin' || fleetRole === 'operator') && !personal ? event : null;
      }
      const access = accessFor(req);
      if (signature(access) !== expected) throw new Error('Visibility changed');
      const sample = projectSample(event.sample as LiveSample, access);
      return sample ? { type: 'telemetry', sample, now: Date.now() } : null;
    } : undefined);
    req.on('close', unsubscribe);
  });
}
