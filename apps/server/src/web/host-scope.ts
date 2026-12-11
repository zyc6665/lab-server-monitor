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
  member_id?: number | null;
}

/** Resolves the signed-in session to a host allow-list. */
export function requestHostScope(db: SqliteDatabase, req: Request): RequestHostScope {
  const session = req.app.locals['session']?.getSession?.(req) as
    | ScopeSession
    | null
    | undefined;
  if (session?.scope !== 'self') {
    return { all: true, memberId: null, hosts: new Set(), accountsByHost: new Map() };
  }
  const memberId = Number(session.member_id);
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
