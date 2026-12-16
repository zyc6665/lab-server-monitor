/**
 * Alerts routes — the Express equivalent of
 * `servermanage/web/routes/alerts.py` (P2 Task 13).
 *
 * Registers the alert surface with the same URL rules, HTTP methods, JSON
 * field names, status codes and template context keys as the Python oracle:
 *
 *   GET    /alerts                                alerts page (`alerts.html`)
 *   GET    /api/alerts                            filtered alert list + counts
 *   POST   /api/alerts/{alert_id}/ack             acknowledge one alert
 *   GET    /api/settings/silences                 list silences
 *   POST   /api/settings/silences                 create one silence
 *   DELETE /api/settings/silences/{silence_id}    delete one silence
 *
 * Behaviour mirrored from the oracle:
 *   - alert status filter defaults to `active`; only
 *     `{active, acknowledged, resolved, all}` are accepted (else `active`)
 *   - alert range filter is one of `{24h, 7d, 30d}`; an unknown non-empty
 *     range on the JSON API -> 400 `{error:"invalid range"}`
 *   - acknowledging a missing alert id is a no-op success (`{ok:true}`),
 *     matching `storage.update_alert`'s silent update
 *   - silences are only writable when `dpapiAvailable()` (or an injected
 *     `writable`); otherwise 409 `{error:"settings_not_writable"}`
 *   - a non-object silence payload -> 400 `{error:"invalid_payload"}`;
 *     invalid silence values -> 400 `{error:<message>}` (SilencesError)
 *   - deleting a missing silence -> 404 `{error:"not_found"}`
 *
 * The middleware gate chain (setup / CSRF / auth / user-mode) is installed by
 * `createWebApp`; this module only registers handlers.
 */
import type { Express, NextFunction, Request, RequestHandler, Response } from 'express';

import type { AppConfig } from '../../config/config';
import { loadEffectiveSettings } from '../../config/service';
import { readSecretText } from '../../config/admin';
import { SECRET_SMTP_PASSWORD } from '../../config/secrets';
import {
  addSilence,
  deleteSilence,
  listSilences,
  SilencesError,
  type SilenceHost,
} from '../../config/silences';
import {
  createNotifierFromTask5,
  type AlertsConfig,
  type DispatchHooks,
  type NotifierProtocol,
} from '../../alerts/engine';
import type { AlertEvent } from '../../alerts/rules';
import type { SmtpConfig } from '../../alerts/mailer';
import {
  acknowledgeAlert,
  alertReadsFor,
  assignAlert,
  countAlertsByStatus,
  getAlert,
  incidentSources,
  notificationHistory,
  recordNotification,
  listAlertTimeline,
  listAlerts,
  markAlertRead,
  resolveAlert,
  setAlertNote,
  type AlertRow,
} from '../../storage/alerts';
import { fetchAlertContext } from '../../storage/metrics-read';
import {
  listDeliveryFailures,
  listDeliveryRetries,
  recordDeliveryFailure,
} from '../../storage/alert-delivery';
import { dpapiAvailable } from '../../storage/dpapi';
import { nowIsoUtc } from '../../storage/time';
import { createTemplating, type Templating } from '../templating';
import { filterVisibleHosts, isAlertVisible, isHostVisible, memberAlertFingerprints, requestHostScope } from '../host-scope';
import { ENDPOINTS } from './registry';
import { toLocalIso as sharedToLocalIso } from '../local-iso';

type SqliteDatabase = import('better-sqlite3').Database;
type Obj = Record<string, unknown>;

/** Alert time-range presets (mirrors `_ALERT_RANGE_HOURS`). */
const ALERT_RANGE_HOURS: Readonly<Record<string, number>> = {
  '24h': 24,
  '7d': 24 * 7,
  '30d': 24 * 30,
};

/** Accepted alert status filters (mirrors `_ALERT_STATUS_FILTERS`). */
const ALERT_STATUS_FILTERS: ReadonlySet<string> = new Set([
  'active',
  'acknowledged',
  'resolved',
  'all',
]);

/** Injected dependencies. Only `db` + `config` are required. */
export interface AlertsRouteDeps {
  /** Open SQLite handle (alerts + silences). */
  db: SqliteDatabase;
  /** Resolved runtime config (host/port/servers/appVersion). */
  config: AppConfig;
  /** Pre-built templating bundle (defaults to a fresh one). */
  templating?: Templating;
  /** `APP_VERSION` used by the templating bundle when `templating` is absent. */
  appVersion?: string;
  /**
   * Whether settings (silences) are writable on this platform. Defaults to
   * `dpapiAvailable()`. A function is re-evaluated per request.
   */
  writable?: boolean | (() => boolean);
  /**
   * Notifier used by the manual "resend failed channels" action. When absent a
   * notifier is built lazily from the effective SMTP settings; tests inject a
   * fake here. Existing behaviour (the six original endpoints) never uses it.
   */
  notifier?: NotifierProtocol;
}

/** Converts an `ENDPOINTS` template (`/x/{name}`) into an Express path. */
function routePath(template: string): string {
  return template.replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, ':$1');
}

/** Wraps a handler so rejected promises reach the Express error handler. */
function wrap(fn: (req: Request, res: Response) => unknown): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res)).catch(next);
  };
}

/** Plain-object check (matches Python's `isinstance(payload, dict)`). */
function isPlainObject(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Coerces a settings fragment to a plain object (`_as_obj`). */
function asObj(value: unknown): Obj {
  return isPlainObject(value) ? value : {};
}

/** Reads the first value of a possibly-repeated query parameter. */
function firstQuery(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    const first = value[0];
    return first === undefined || first === null ? undefined : String(first);
  }
  return value === undefined || value === null ? undefined : String(value);
}

/** Python `_truthy_arg`: `None`→default; bool→itself; else trimmed string not in the falsy set. */
function truthyArg(value: unknown, defaultValue = false): boolean {
  if (value === null || value === undefined) return defaultValue;
  if (typeof value === 'boolean') return value;
  const text = String(value).trim().toLowerCase();
  return !['0', 'false', 'no', 'off', ''].includes(text);
}

/** `_alert_status_filter`: strip and keep only known filters, else `active`. */
function alertStatusFilter(value: unknown): string {
  const status = String(value ?? '').trim();
  return ALERT_STATUS_FILTERS.has(status) ? status : 'active';
}

/** `_alert_range_since`: the earliest timestamp for a preset, or `null`. */
function alertRangeSince(rangeKey: string): Date | null {
  const key = String(rangeKey ?? '').trim();
  if (!Object.prototype.hasOwnProperty.call(ALERT_RANGE_HOURS, key)) return null;
  return new Date(Date.now() - ALERT_RANGE_HOURS[key] * 60 * 60 * 1000);
}

/** Formats an instant as an offset-qualified ISO string in `timeZone`. */
function toLocalIso(value: unknown, timeZone: string): string | null {
  return sharedToLocalIso(value, timeZone) as string | null;
}

/** Resolves the configured display timezone (defaults to `Asia/Shanghai`). */
function readTimezone(db: SqliteDatabase): string {
  const settings = loadEffectiveSettings(db);
  const monitoring = asObj(settings.monitoring);
  const rawTz = monitoring.timezone;
  return typeof rawTz === 'string' && rawTz ? rawTz : 'Asia/Shanghai';
}

/** Desktop-notification preferences exposed to the web UI. */
function readNotificationSettings(db: SqliteDatabase): { desktop: boolean } {
  const settings = loadEffectiveSettings(db) as unknown as Obj;
  const alerts = asObj(settings.alerts);
  return { desktop: alerts.desktop_notification !== false };
}

/** `_localize_alerts`: copy each row with `created_at` in the display timezone. */
function localizeAlerts(rows: AlertRow[], timeZone: string): AlertRow[] {
  return rows.map((row) => ({ ...row, created_at: toLocalIso(row.created_at, timeZone) as string }));
}

/** Registers the alerts page + API routes on `app`. */
export function registerAlertsRoutes(app: Express, deps: AlertsRouteDeps): void {
  const { db, config } = deps;
  const templating = deps.templating ?? createTemplating({ appVersion: deps.appVersion });

  const isWritable = (): boolean => {
    if (deps.writable === undefined) return dpapiAvailable();
    return typeof deps.writable === 'function' ? deps.writable() : deps.writable;
  };

  /** JSON body when the request is JSON, else `null` (matches `get_json(silent=True)`). */
  const jsonBody = (req: Request): unknown => (req.is('application/json') ? req.body : null);

  /** Parses an `<int:...>` route segment; returns `null` for non-integers. */
  const intParam = (value: string | string[] | undefined): number | null => {
    const text = String(Array.isArray(value) ? (value[0] ?? '') : (value ?? '')).trim();
    return /^\d+$/.test(text) ? Number(text) : null;
  };

  /** The current session username, or `null` (matches `session.get("username")`). */
  const currentUser = (req: Request): string | null => {
    const session = req.app.locals.session as
      | { getSession?: (req: Request) => { username?: string | null } | null }
      | undefined;
    return session?.getSession?.(req)?.username ?? null;
  };

  const hosts = (): SilenceHost[] =>
    config.servers.map((server) => ({ name: server.name, group: server.group }));

  // --- Delivery-failure helpers -----------------------------------------

  /** Reads one alert row by id, or `null` (storage has no get-by-id helper). */
  const alertRowById = (alertId: number): AlertRow | null => {
    const row = db.prepare('SELECT * FROM alerts WHERE id = ?').get(alertId) as
      | AlertRow
      | undefined;
    return row ?? null;
  };

  /** Rebuilds the notifier event shape from a persisted alert row. */
  const buildAlertEvent = (row: AlertRow): AlertEvent => ({
    host_name: row.host_name ?? '',
    category: row.category ?? '',
    severity: row.severity ?? '',
    title: row.title ?? '',
    message: row.message ?? '',
    fingerprint: row.fingerprint ?? '',
    reasons: [],
  });

  /** Effective `AlertsConfig` (from `settings.alerts`) for manual resend. */
  const alertsConfigFor = (): AlertsConfig => {
    const settings = loadEffectiveSettings(db) as unknown as Obj;
    const raw = asObj(settings.alerts);
    return { enabled: true, ...raw } as unknown as AlertsConfig;
  };

  /** Effective SMTP config (mirrors the runtime wiring's resolver). */
  const smtpConfigFor = (): SmtpConfig | null => {
    const settings = loadEffectiveSettings(db) as unknown as Obj;
    const smtp = asObj(settings.smtp);
    const host = typeof smtp.host === 'string' ? smtp.host.trim() : '';
    if (!host) return null;
    const rawPort = smtp.port;
    const port = typeof rawPort === 'number' ? rawPort : Number(rawPort) || 587;
    const rawToList = smtp.to_addrs;
    const toAddrs = Array.isArray(rawToList)
      ? rawToList.map((item) => String(item)).filter((item) => item !== '')
      : typeof rawToList === 'string'
        ? rawToList.split(/[,\s]+/).filter((item) => item !== '')
        : [];
    const useSsl = smtp.use_ssl === true || smtp.use_ssl === 'true';
    return {
      host,
      port,
      username: typeof smtp.username === 'string' ? smtp.username : '',
      password: readSecretText(db, SECRET_SMTP_PASSWORD) ?? '',
      useSsl,
      fromAddr: typeof smtp.from_addr === 'string' ? smtp.from_addr : '',
      toAddrs,
    };
  };

  /** Lazily resolved notifier for manual resend (injectable in tests). */
  let cachedNotifier: NotifierProtocol | null | undefined;
  const resolveNotifier = (): NotifierProtocol | null => {
    if (deps.notifier) return deps.notifier;
    if (cachedNotifier !== undefined) return cachedNotifier;
    try {
      cachedNotifier = createNotifierFromTask5({ smtp: smtpConfigFor() });
    } catch {
      cachedNotifier = null;
    }
    return cachedNotifier;
  };

  /** Validates a bulk `{ids: number[]}` payload (1..200 unique integers). */
  const parseAlertIds = (payload: Obj): number[] | null => {
    const raw = payload.ids;
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > 200) return null;
    const ids: number[] = [];
    for (const item of raw) {
      if (typeof item !== 'number' || !Number.isInteger(item) || item <= 0) return null;
      if (!ids.includes(item)) ids.push(item);
    }
    return ids;
  };

  // --- Alerts page -------------------------------------------------------

  app.get(
    ENDPOINTS.alerts_page,
    wrap((req, res) => {
      let rangeKey = String(firstQuery(req.query.range) ?? '').trim();
      if (!Object.prototype.hasOwnProperty.call(ALERT_RANGE_HOURS, rangeKey)) rangeKey = '';
      const alertStatus = alertStatusFilter(firstQuery(req.query.status));
      const since = alertRangeSince(rangeKey);
      const timeZone = readTimezone(db);
      const scope = requestHostScope(db, req);
      const fingerprints = scope.all ? null : memberAlertFingerprints(scope);
      const rows = filterVisibleHosts(
        scope,
        listAlerts(db, {
          status: alertStatus === 'all' ? null : alertStatus,
          since,
          hosts: scope.all ? null : [...scope.hosts],
          fingerprints,
        }),
        (row) => row.host_name ?? '',
      );
      const alerts = localizeAlerts(rows, timeZone);
      const visibleHosts = config.servers
        .map((server) => server.name)
        .filter((name) => isHostVisible(scope, name));
      templating.renderPage(res, 'alerts.html', {
        active_page: 'alerts',
        alerts,
        hosts: visibleHosts,
        alert_range: rangeKey,
        alert_status: alertStatus,
        alert_counts: countAlertsByStatus(db, {
          since,
          hosts: scope.all ? null : [...scope.hosts],
          fingerprints,
        }),
      });
    }),
  );

  // --- Alerts API --------------------------------------------------------

  app.get(
    ENDPOINTS.api_alerts,
    wrap((req, res) => {
      const statusFilter = alertStatusFilter(firstQuery(req.query.status));
      const status = statusFilter === 'all' ? null : statusFilter;
      const rangeKey = String(firstQuery(req.query.range) ?? '').trim();
      if (rangeKey && !Object.prototype.hasOwnProperty.call(ALERT_RANGE_HOURS, rangeKey)) {
        res.status(400).json({ error: 'invalid range' });
        return;
      }
      const since = alertRangeSince(rangeKey);
      const timeZone = readTimezone(db);
      const assignee = String(firstQuery(req.query.assignee) ?? '').trim() || null;
      const category = String(firstQuery(req.query.category) ?? '').trim() || null;
      const host = String(firstQuery(req.query.host) ?? '').trim() || null;
      const from = String(firstQuery(req.query.from) ?? '').trim() || null;
      const to = String(firstQuery(req.query.to) ?? '').trim() || null;
      const scope = requestHostScope(db, req);
      if (host !== null && !isHostVisible(scope, host)) {
        res.status(403).json({ error: 'forbidden_host', scope: 'self' });
        return;
      }
      const scopedHosts = scope.all ? null : host === null ? [...scope.hosts] : [host];
      const fingerprints = scope.all ? null : memberAlertFingerprints(scope);
      const limit = Math.max(1, Math.min(500, intParam(firstQuery(req.query.limit)) ?? 200));
      const offset = Math.min(Number.MAX_SAFE_INTEGER, intParam(firstQuery(req.query.offset)) ?? 0);
      const filters = {
        since: from ?? since,
        until: to,
        assignee,
        category,
        host,
        hosts: scopedHosts,
        fingerprints,
      };
      const rows = listAlerts(db, { ...filters, status, limit, offset });
      const counts = countAlertsByStatus(db, filters);
      const alerts = localizeAlerts(rows, timeZone) as unknown as Obj[];
      // For self-service members, annotate each alert with this member's own
      // "read" marker so the UI can distinguish read from unread without ever
      // changing the global workflow status.
      if (!scope.all) {
        const user = currentUser(req);
        if (user) {
          const reads = alertReadsFor(db, user, alerts.map((row) => Number(row['id'])));
          for (const row of alerts) {
            row['read_at'] = reads.get(Number(row['id'])) ?? null;
          }
        }
      }
      res.json({
        alerts,
        counts,
        pagination: { limit, offset, total: counts[(status ?? 'total') as keyof typeof counts] },
        assignees: [...new Set(rows.map((row) => row.assignee).filter((value): value is string => Boolean(value)))].sort(),
        notifications: readNotificationSettings(db),
      });
    }),
  );

  // --- Bulk actions (must precede `/api/alerts/:alert_id/...`) -----------

  app.post(
    '/api/alerts/bulk/ack',
    wrap((req, res) => {
      const payload = jsonBody(req);
      if (!isPlainObject(payload)) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      const ids = parseAlertIds(payload);
      if (!ids) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      const scope = requestHostScope(db, req);
      const user = currentUser(req);
      let acknowledged = 0;
      let read = 0;
      let skipped = 0;
      for (const alertId of ids) {
        const alert = getAlert(db, alertId);
        if (!alert || !isAlertVisible(scope, alert)) {
          skipped += 1;
          continue;
        }
        if (scope.all) {
          // Operators acknowledge only *active* alerts; already-acknowledged or
          // resolved alerts are left untouched (no stale page can reopen them).
          if (acknowledgeAlert(db, alertId, { by: user ?? 'admin', now: new Date() })) {
            acknowledged += 1;
          } else {
            skipped += 1;
          }
        } else if (user && markAlertRead(db, alertId, user)) {
          // Members only mark their own visible alerts as read.
          read += 1;
        } else {
          skipped += 1;
        }
      }
      const body: Obj = { ok: true };
      if (scope.all) {
        body['acknowledged'] = acknowledged;
      } else {
        body['read'] = read;
      }
      if (skipped > 0) {
        body['skipped'] = skipped;
      }
      res.json(body);
    }),
  );

  app.post(
    '/api/alerts/bulk/silence',
    wrap((req, res) => {
      if (!isWritable()) {
        res.status(409).json({ error: 'settings_not_writable' });
        return;
      }
      const payload = jsonBody(req);
      if (!isPlainObject(payload)) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      const ids = parseAlertIds(payload);
      const hours = payload.hours;
      if (
        !ids ||
        typeof hours !== 'number' ||
        !Number.isInteger(hours) ||
        hours < 1 ||
        hours > 720
      ) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      const now = new Date();
      const startsAt = nowIsoUtc(now);
      const endsAt = nowIsoUtc(new Date(now.getTime() + hours * 3600 * 1000));
      const reason = `批量静默 ${hours} 小时`;
      try {
        let silenced = 0;
        for (const alertId of ids) {
          const row = alertRowById(alertId);
          if (!row) continue;
          addSilence(db, 'host', row.host_name, reason, startsAt, endsAt, currentUser(req), {
            writable: true,
            hosts: hosts(),
          });
          silenced += 1;
        }
        res.json({ ok: true, silenced });
      } catch (err) {
        if (err instanceof SilencesError) {
          res.status(400).json({ error: err.message });
          return;
        }
        throw err;
      }
    }),
  );

  // --- Delivery failures -------------------------------------------------

  app.get(
    '/api/alerts/delivery-failures',
    wrap((req, res) => {
      // Delivery failures include alert ids beyond a self member's hosts.
      // Self users cannot resend anyway (POST resend requires operator), so
      // return an empty ledger instead of leaking fleet alert identifiers.
      if (!requestHostScope(db, req).all) {
        res.json({ failures: [] });
        return;
      }
      const raw = firstQuery(req.query.alert_id);
      let alertId: number | undefined;
      if (raw !== undefined) {
        const parsed = Number(raw);
        if (!Number.isInteger(parsed) || parsed <= 0) {
          res.status(400).json({ error: 'invalid_payload' });
          return;
        }
        alertId = parsed;
      }
      const failures = listDeliveryFailures(db, alertId === undefined ? {} : { alertId });
      res.json({ failures });
    }),
  );

  app.get(
    ENDPOINTS.api_alert_delivery_retries,
    wrap((req, res) => {
      if (!requestHostScope(db, req).all) {
        res.json({ retries: [] });
        return;
      }
      const includeDead = firstQuery(req.query.include_dead) === '1';
      const retries = listDeliveryRetries(db, { includeDead });
      res.json({ retries });
    }),
  );

  app.post(
    '/api/alerts/:alert_id/resend',
    wrap(async (req, res) => {
      const alertId = intParam(req.params.alert_id);
      if (alertId === null) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      const row = alertRowById(alertId);
      if (!row) {
        res.status(404).json({ error: 'not_found' });
        return;
      }

      const failedChannels: string[] = [];
      for (const failure of listDeliveryFailures(db, { alertId })) {
        if (!failedChannels.includes(failure.channel)) failedChannels.push(failure.channel);
      }
      if (failedChannels.length === 0) {
        res.json({ ok: true, resent: [] });
        return;
      }

      const notifier = resolveNotifier();
      if (!notifier) {
        res.status(502).json({ error: 'resend_failed', message: '通知通道未配置' });
        return;
      }

      let lastError = '';
      const hooks: DispatchHooks = {
        only: failedChannels,
        onChannelFailure: (failure) => {
          lastError = failure.error;
          try {
            recordDeliveryFailure(db, {
              alertId,
              channel: failure.channel,
              target: failure.target ?? null,
              error: failure.error,
            });
          } catch {
            // Visibility is best-effort.
          }
        },
      };

      let accepted: string[] = [];
      try {
        accepted = await notifier.dispatch(buildAlertEvent(row), alertsConfigFor(), hooks);
      } catch (err) {
        res.status(502).json({
          error: 'resend_failed',
          message: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      recordNotification(db, alertId, 'manual', accepted, row.severity);
      if (accepted.length === 0) {
        res.status(502).json({
          error: 'resend_failed',
          message: lastError || '所有通道仍然发送失败',
        });
        return;
      }
      res.json({ ok: true, resent: [...accepted] });
    }),
  );

  // --- Maintenance windows (silences that keep alerts open) --------------

  app.post(
    ENDPOINTS.api_add_maintenance,
    wrap((req, res) => {
      if (!isWritable()) {
        res.status(409).json({ error: 'settings_not_writable' });
        return;
      }
      const payload = jsonBody(req);
      if (!isPlainObject(payload)) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      const scopeType = typeof payload.scope_type === 'string' ? payload.scope_type : '';
      const scope = typeof payload.scope === 'string' ? payload.scope : null;
      const reason = typeof payload.reason === 'string' ? payload.reason.trim() : '';
      const startsAt = typeof payload.starts_at === 'string' ? payload.starts_at : '';
      const endsAt = typeof payload.ends_at === 'string' ? payload.ends_at : '';
      if (!reason || !startsAt || !endsAt) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      try {
        const id = addSilence(
          db,
          scopeType,
          scope,
          reason,
          startsAt,
          endsAt,
          currentUser(req),
          { writable: true, hosts: hosts(), resolveOpen: false },
        );
        res.json({ ok: true, id });
      } catch (err) {
        if (err instanceof SilencesError) {
          res.status(400).json({ error: err.message });
          return;
        }
        throw err;
      }
    }),
  );

  app.delete(
    routePath(ENDPOINTS.api_delete_maintenance),
    wrap((req, res) => {
      if (!isWritable()) {
        res.status(409).json({ error: 'settings_not_writable' });
        return;
      }
      const silenceId = intParam(req.params.silence_id);
      if (silenceId === null || !deleteSilence(db, silenceId)) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      res.json({ ok: true });
    }),
  );

  // --- Alert workflow (detail / assign / ack / resolve / note) -----------

  app.get(
    routePath(ENDPOINTS.api_alert_detail),
    wrap((req, res) => {
      const alertId = intParam(req.params.alert_id);
      const row = alertId === null ? null : getAlert(db, alertId);
      if (row === null || alertId === null) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      const scope = requestHostScope(db, req);
      if (!isAlertVisible(scope, row)) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      const timeZone = readTimezone(db);
      res.json({
        alert: localizeAlerts([row], timeZone)[0],
        timeline: listAlertTimeline(db, row.id),
        ...(scope.all ? {
          evidence: db.prepare('SELECT * FROM alert_evidence WHERE alert_id=?').get(row.id) ?? null,
          retries: db.prepare(`SELECT channel, attempts, next_attempt_at, dead FROM alert_delivery_retries
            WHERE alert_id IN (SELECT source_id FROM alert_incident_members WHERE incident_id=?)`).all(row.id),
          sources: incidentSources(db, row.id, intParam(firstQuery(req.query.source_offset)) ?? 0),
          attempts: notificationHistory(db, row.id, intParam(firstQuery(req.query.attempt_offset)) ?? 0),
        } : {}),
      });
    }),
  );

  app.get(
    routePath(ENDPOINTS.api_alert_context),
    wrap((req, res) => {
      const alertId = intParam(req.params.alert_id);
      const row = alertId === null ? null : getAlert(db, alertId);
      if (row === null || alertId === null) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      if (!isAlertVisible(requestHostScope(db, req), row)) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      const windowRaw = intParam(req.query.window_minutes as string | string[] | undefined);
      const windowMinutes = windowRaw === null ? 30 : Math.max(1, Math.min(1440, windowRaw));
      const context = fetchAlertContext(db, row, {
        windowMinutes,
        tz: readTimezone(db),
      });
      res.json({
        alert: localizeAlerts([row], readTimezone(db))[0],
        point: context.point,
        series: context.series,
        timeline: listAlertTimeline(db, alertId),
      });
    }),
  );

  app.post(
    routePath(ENDPOINTS.api_assign_alert),
    wrap((req, res) => {
      const alertId = intParam(req.params.alert_id);
      if (alertId === null || getAlert(db, alertId) === null) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      if (!requestHostScope(db, req).all) {
        res.status(403).json({ error: 'forbidden', scope: 'self' });
        return;
      }
      const payload = jsonBody(req);
      if (!isPlainObject(payload)) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      const raw = payload.assignee;
      if (raw !== null && raw !== undefined && typeof raw !== 'string') {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      assignAlert(db, alertId, typeof raw === 'string' ? raw.trim() || null : null, {
        by: currentUser(req) ?? undefined,
      });
      res.json({ ok: true });
    }),
  );

  app.post(
    routePath(ENDPOINTS.api_resolve_alert),
    wrap((req, res) => {
      const alertId = intParam(req.params.alert_id);
      if (alertId === null || getAlert(db, alertId) === null) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      if (!requestHostScope(db, req).all) {
        res.status(403).json({ error: 'forbidden', scope: 'self' });
        return;
      }
      const payload = jsonBody(req);
      const note = isPlainObject(payload) && typeof payload.note === 'string' ? payload.note : null;
      resolveAlert(db, alertId, { by: currentUser(req) ?? undefined, note });
      res.json({ ok: true });
    }),
  );

  app.post(
    routePath(ENDPOINTS.api_note_alert),
    wrap((req, res) => {
      const alertId = intParam(req.params.alert_id);
      if (alertId === null) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      const alert = getAlert(db, alertId);
      if (!alert) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      if (!isAlertVisible(requestHostScope(db, req), alert)) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      const payload = jsonBody(req);
      if (!isPlainObject(payload) || typeof payload.note !== 'string') {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      setAlertNote(db, alertId, payload.note);
      res.json({ ok: true });
    }),
  );

  app.post(
    routePath(ENDPOINTS.api_ack_alert),
    wrap((req, res) => {
      const alertId = intParam(req.params.alert_id);
      const visibleAlert = alertId === null ? null : getAlert(db, alertId);
      // Preserve the historical idempotent "ack unknown alert" response, but
      // never reveal an alert that exists on a host outside the caller's scope.
      if (visibleAlert && !isAlertVisible(requestHostScope(db, req), visibleAlert)) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      let readOnly = false;
      if (alertId !== null) {
        const payload = jsonBody(req);
        const body = isPlainObject(payload) ? payload : {};
        const assignee = typeof body.assignee === 'string' ? body.assignee : undefined;
        const note = typeof body.note === 'string' ? body.note : undefined;
        const user = currentUser(req);
        const scope = requestHostScope(db, req);
        if (!scope.all && user) {
          // A member "acknowledging" an alert only records a personal read
          // marker; ownership/escalation state stays operator-controlled.
          markAlertRead(db, alertId, user);
          readOnly = true;
        } else {
          acknowledgeAlert(db, alertId, {
            by: user ?? 'admin',
            assignee,
            note,
            now: new Date(),
          });
        }
      }
      res.json(readOnly ? { ok: true, read: true } : { ok: true });
    }),
  );

  // --- Silences API ------------------------------------------------------

  app.get(
    ENDPOINTS.api_list_silences,
    wrap((req, res) => {
      const activeOnly = truthyArg(firstQuery(req.query.active_only), true);
      // Silences can name hosts/groups across the whole fleet. A self member
      // only gets an empty view; the edit endpoints remain operator-only.
      if (!requestHostScope(db, req).all) {
        res.json({ silences: [] });
        return;
      }
      res.json({ silences: listSilences(db, { activeOnly }) });
    }),
  );

  app.post(
    ENDPOINTS.api_add_silence,
    wrap((req, res) => {
      if (!isWritable()) {
        res.status(409).json({ error: 'settings_not_writable' });
        return;
      }
      const payload = jsonBody(req);
      if (!isPlainObject(payload)) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      try {
        const reason = payload.reason ? String(payload.reason) : '';
        const id = addSilence(
          db,
          payload.scope_type as string,
          payload.scope as string | null | undefined,
          reason,
          payload.starts_at as string,
          payload.ends_at as string,
          currentUser(req),
          { writable: true, hosts: hosts() },
        );
        res.json({ ok: true, id });
      } catch (err) {
        if (err instanceof SilencesError) {
          res.status(400).json({ error: err.message });
          return;
        }
        throw err;
      }
    }),
  );

  app.delete(
    routePath(ENDPOINTS.api_delete_silence),
    wrap((req, res) => {
      if (!isWritable()) {
        res.status(409).json({ error: 'settings_not_writable' });
        return;
      }
      const silenceId = intParam(req.params.silence_id);
      if (silenceId === null || !deleteSilence(db, silenceId)) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      res.json({ ok: true });
    }),
  );
}
