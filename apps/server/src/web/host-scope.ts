/**
 * Request-scoped host visibility.
 *
 * Central-server accounts with `scope=self` may only reach hosts where their
 * laboratory member has a linked server account. Administrators, operators and
 * legacy sessions are unscoped. The helper is deliberately independent of the
 * role gate: role answers "what may this account do", scope answers "which
 * hosts may it see".
 */
import type { Request } from 'express';

import { getMemberAccountMap } from '../storage/members';
import { apiTokenPrincipal } from './middleware/api-token';

type SqliteDatabase = import('better-sqlite3').Database;

export interface RequestHostScope {
  /** True for admin/operator/legacy sessions. */
  all: boolean;
  memberId: number | null;
  /** Empty when a self-scoped account has no linked server accounts. */
  hosts: Set<string>;
  /** Linked account names per host, used to trim host-detail user tables. */
  accountsByHost: Map<string, Set<string>>;
}

interface ScopeSession {
  scope?: string;
  role?: string;
  member_id?: number | null;
}

/** Resolves the signed-in session to a host allow-list. */
export function requestHostScope(db: SqliteDatabase, req: Request): RequestHostScope {
  const token = apiTokenPrincipal(req);
  const session = req.app.locals['session']?.getSession?.(req) as
    | ScopeSession
    | null
    | undefined;
  const selfScoped = token
    ? token.scope === 'self'
    : session?.scope === 'self' || session?.role === 'viewer';
  if (!selfScoped) {
    return { all: true, memberId: null, hosts: new Set(), accountsByHost: new Map() };
  }
  const memberId = Number(token ? token.member_id : session?.member_id);
  if (!Number.isInteger(memberId) || memberId <= 0) {
    return { all: false, memberId: null, hosts: new Set(), accountsByHost: new Map() };
  }
  const byHost = getMemberAccountMap(db, memberId);
  return { all: false, memberId, hosts: new Set(byHost.keys()), accountsByHost: byHost };
}

/** True when `hostName` is visible to the request's scope. */
export function isHostVisible(scope: RequestHostScope, hostName: string): boolean {
  return scope.all || scope.hosts.has(hostName);
}

/** Restricts an alert/row list to visible hosts. */
export function filterVisibleHosts<T>(
  scope: RequestHostScope,
  rows: readonly T[],
  hostOf: (row: T) => string,
): T[] {
  return scope.all ? [...rows] : rows.filter((row) => scope.hosts.has(hostOf(row)));
}

/** Host names the scope may see, preserving the caller's order. */
export function visibleHostNames(scope: RequestHostScope, names: readonly string[]): string[] {
  return scope.all ? [...names] : names.filter((name) => scope.hosts.has(name));
}

/**
 * Removes process/login rows that belong to other users from a host metric
 * payload. Aggregate host metrics (CPU, memory, disk, GPU summary) stay
 * visible; only rows that name an account are filtered.
 */
export function filterMetricsForAccounts(
  metrics: unknown,
  allowed: ReadonlySet<string>,
): unknown {
  if (metrics === null || typeof metrics !== 'object' || Array.isArray(metrics)) {
    return metrics;
  }
  const source = metrics as Record<string, unknown>;
  const keep = (value: unknown): unknown => {
    if (!Array.isArray(value)) return value;
    return value.filter((row) => {
      if (row === null || typeof row !== 'object') return false;
      const username = (row as Record<string, unknown>)['username'];
      return typeof username === 'string' && allowed.has(username);
    });
  };
  return {
    ...source,
    logged_in_users: keep(source['logged_in_users']),
    process_counts_by_user: keep(source['process_counts_by_user']),
    top_cpu_processes: keep(source['top_cpu_processes']),
    top_memory_processes: keep(source['top_memory_processes']),
    gpu_processes: keep(source['gpu_processes']),
  };
}
