/**
 * 管理员操作中心 — one place to answer "what needs attention right now?".
 *
 *   GET /operations       aggregated admin operations page (`operations.html`)
 *   GET /api/operations   JSON snapshot used by the page and by API clients
 *
 * The snapshot deliberately reuses the same storage readers as the individual
 * pages (alerts, tasks, account links, disk health, audit, user operations), so
 * the operation center never becomes a second, subtly different source of truth.
 */
import type { Express } from 'express';

import type { AppConfig } from '../../config/config';
import type { AlertRow } from '../../storage/alerts';
import { activeIncidentSummary, listAlerts } from '../../storage/alerts';
import { listLinkRequests } from '../../storage/account-link-requests';
import { listClaims } from '../../storage/container-bindings';
import { listAudit } from '../../storage/audit';
import { getAllDiskHealth } from '../../storage/disk';
import {
  listMembers,
  listServerAccountLinks,
  type ServerAccountLinkRow,
} from '../../storage/members';
import { nowIsoUtc } from '../../storage/time';
import { listUserOperations, type UserOperation } from '../../storage/users';
import { createTemplating, type Templating } from '../templating';
import type { TasksScheduler, TasksSchedulerSource, TaskSummary } from './tasks';
import { buildTaskSummaries } from './tasks';
import { ENDPOINTS } from './registry';
import { diskHealthSummary } from './disk-health';
import { resourceReport } from '../../runtime/live-stats';
import { changeReservation, ReservationError, reservations } from '../../storage/gpu-reservations';

type SqliteDatabase = import('better-sqlite3').Database;

/** Dependencies for {@link registerOperationsRoutes}. */
export interface OperationsRouteDeps {
  db: SqliteDatabase;
  config: AppConfig;
  /** Late-bound scheduler (same source as the task center). */
  scheduler: TasksSchedulerSource;
  templating?: Templating;
  appVersion?: string;
}

const TASK_OVERDUE_GRACE_MS = 5 * 60 * 1000;

/** Resolve the possibly late-bound scheduler. */
function resolveScheduler(source: TasksSchedulerSource): TasksScheduler | null {
  return typeof source === 'function' ? source() : source;
}

/** True when an ISO timestamp is in the past. */
function isPast(value: string | null | undefined, now: number): boolean {
  if (!value) return false;
  const at = Date.parse(value);
  return Number.isFinite(at) && at < now;
}

/** A compact alert row for the operation center. */
function alertItem(alert: AlertRow): Record<string, unknown> {
  return {
    id: alert.id,
    host: alert.host_name,
    severity: alert.severity,
    title: alert.title,
    status: alert.status,
    assignee: alert.assignee,
    created_at: alert.created_at,
    sla_due_at: alert.sla_due_at,
    last_seen_at: alert.last_seen_at,
    occurrence_count: alert.occurrence_count,
    source_count: alert.source_count,
  };
}

/** A compact account-link row with the member display name. */
function linkItem(link: ServerAccountLinkRow): Record<string, unknown> {
  return {
    id: link.id,
    host: link.host_name,
    username: link.username,
    member_id: link.member_id,
    member_name: link.display_name ?? null,
    status: link.status,
    source: link.source,
    updated_at: link.updated_at,
  };
}

/** A problem task row (failed or overdue). */
function taskItem(task: TaskSummary): Record<string, unknown> {
  return {
    name: task.name,
    schedule: task.schedule,
    running: task.running,
    last_ok: task.last_ok,
    last_error: task.last_error,
    last_finished_at: task.last_finished_at,
    next_run_at: task.next_run_at,
    failure_count: task.failure_count,
  };
}

/** Build the operation-center snapshot. */
export function buildOperationsSnapshot(
  db: SqliteDatabase,
  schedulerSource: TasksSchedulerSource,
): Record<string, unknown> {
  const now = Date.now();
  const generatedAt = nowIsoUtc();

  const alerts = activeIncidentSummary(db, new Date(now));
  const unconfirmed = db.prepare(`SELECT COUNT(*) FROM alert_incidents WHERE status IN ('active','acknowledged')
    AND COALESCE(suppressed,0)=0 AND COALESCE(notified_channels,'')='' AND last_notified_at IS NULL`).pluck().get();
  const retries = db.prepare(`SELECT COUNT(DISTINCT members.incident_id) FROM alert_delivery_retries retry
    JOIN alert_incident_members members ON members.source_id=retry.alert_id
    JOIN alerts root ON root.id=members.incident_id WHERE root.status IN ('active','acknowledged')`).pluck().get();
  const topAlerts = listAlerts(db, { status: 'active', limit: 6, criticalFirst: true });

  const scheduler = resolveScheduler(schedulerSource);
  const tasks = buildTaskSummaries(db, scheduler);
  const failedTasks = tasks.filter((task) => task.last_ok === false);
  const overdueTasks = tasks.filter(
    (task) =>
      !task.running &&
      !failedTasks.some((failed) => failed.name === task.name) &&
      isPast(task.next_run_at, now - TASK_OVERDUE_GRACE_MS),
  );
  const problemTasks = [...failedTasks, ...overdueTasks].slice(0, 8);

  const conflicts = listServerAccountLinks(db, { status: 'conflict' });
  const unmatched = listServerAccountLinks(db, { status: 'unmatched' });
  const members = listMembers(db);
  const membersWithoutLogin = members.filter(
    (member) => member.status === 'active' && member.login_username === null,
  );
  const linkRequestsPending = listLinkRequests(db, { status: 'pending' }).length;
  const containerClaimsPending = listClaims(db, { status: 'pending' }).length;

  const diskHosts: Array<Record<string, unknown>> = [];
  let diskWarning = 0;
  let diskCritical = 0;
  for (const snapshot of getAllDiskHealth(db)) {
    const counts = diskHealthSummary(snapshot);
    const { warning, critical } = counts;
    if (warning === 0 && critical === 0) continue;
    diskWarning += warning;
    diskCritical += critical;
    diskHosts.push({
      host: snapshot.host_name,
      status: critical > 0 ? 'critical' : 'warning',
      warning,
      critical,
      collected_at: snapshot.collected_at,
    });
  }
  diskHosts.sort((a, b) => {
    const rank = String(a.status) === 'critical' ? 0 : 1;
    const other = String(b.status) === 'critical' ? 0 : 1;
    return rank - other || String(a.host).localeCompare(String(b.host));
  });

  const recentAudit = listAudit(db, { limit: 8 });
  const recentOperations: UserOperation[] = listUserOperations(db, { limit: 8 });

  return {
    generated_at: generatedAt,
    telemetry: resourceReport(db, now),
    summary: {
      alerts_unconfirmed: unconfirmed,
      alerts_retrying_or_failed: retries,
      alerts_active: alerts.active,
      alerts_unassigned: alerts.unassigned,
      alerts_overdue: alerts.overdue,
      tasks_failed: failedTasks.length,
      tasks_overdue: overdueTasks.length,
      links_conflict: conflicts.length,
      links_unmatched: unmatched.length,
      link_requests_pending: linkRequestsPending,
      container_claims_pending: containerClaimsPending,
      disk_warning: diskWarning,
      disk_critical: diskCritical,
      members_without_login: membersWithoutLogin.length,
    },
    alerts: {
      active_count: alerts.active,
      unassigned_count: alerts.unassigned,
      overdue_count: alerts.overdue,
      items: topAlerts.map(alertItem),
    },
    tasks: {
      failed_count: failedTasks.length,
      overdue_count: overdueTasks.length,
      items: problemTasks.map(taskItem),
    },
    accounts: {
      conflict_count: conflicts.length,
      unmatched_count: unmatched.length,
      conflicts: conflicts.slice(0, 6).map(linkItem),
      unmatched: unmatched.slice(0, 6).map(linkItem),
      members_without_login: membersWithoutLogin.length,
    },
    disk: {
      warning: diskWarning,
      critical: diskCritical,
      hosts: diskHosts.slice(0, 8),
    },
    recent: {
      audit: recentAudit,
      user_operations: recentOperations,
    },
  };
}

/** Register the operation-center page and API. */
export function registerOperationsRoutes(app: Express, deps: OperationsRouteDeps): void {
  const templating =
    deps.templating ?? createTemplating({ appVersion: deps.appVersion ?? deps.config.appVersion });

  app.get(ENDPOINTS.operations_page, (_req, res) => {
    templating.renderPage(res, 'operations.html', { active_page: 'operations' });
  });

  app.get(ENDPOINTS.api_operations, (_req, res) => {
    const bus = app.locals.eventBus as import('../../runtime/event-bus').EventBus | undefined;
    const latest = new Map(bus?.live.latest().map(point => [point.host, point]));
    const hosts = deps.config.servers.map(({ name }) => {
      const point = latest.get(name);
      return { host: name, source: point?.source, received_at: point?.received_at, quality: point?.quality,
        interval_ms: point?.interval_ms, jobs_quality: point?.jobs_quality, cards: point?.gpus.length,
        probe_cpu: point?.probe_cpu, probe_peak_kib: point?.probe_peak_kib, points: bus?.live.history(name).length };
    });
    res.json({ ...buildOperationsSnapshot(deps.db, deps.scheduler), live_status: { clients: bus?.size, hosts },
      reservations: reservations(deps.db, deps.config, null, Date.now(), bus?.live) });
  });

  app.post(ENDPOINTS.api_operations_reservations, (req, res) => {
    try {
      res.json(changeReservation(deps.db, deps.config, null, req.body ?? {}, app.locals.eventBus?.live));
    } catch (error) {
      if (!(error instanceof ReservationError)) throw error;
      res.status(error.status).json({ error: 'reservation_failed', message: error.message });
    }
  });
}
