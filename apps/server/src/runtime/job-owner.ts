/**
 * Live job ownership resolution.
 *
 * The probe reports *facts* (host process account, container id, GPU UUID).
 * This module turns those facts into an attribution using the audited binding
 * data. It deliberately does **not** guess: a root process is never attributed
 * to a laboratory member, a container name is never used as a binding key, and
 * only the full 64-hex container id links a process to a container binding.
 *
 * Validation mirrors `storage/container-bindings.resolveContainerOwner` but
 * loads every active binding for a host instance in a single bulk query (no
 * per-container N+1 lookups). Ownership is cached per host and invalidated the
 * moment any write touches the database (`total_changes()`), so a revoke or
 * transfer stops personal attribution immediately rather than after a TTL — and
 * never at per-PID, per-viewer frequency.
 *
 * Historical / booking statistics (job_owner_segments) are a future phase (B5);
 * this module only resolves the *current* attribution for live feeds.
 */
import { isExpired, normalizeContainerId, type ContainerOwner } from '../storage/container-bindings';
import type { LiveJob, LiveJobOwner, OwnerSource } from './telemetry';

type SqliteDatabase = import('better-sqlite3').Database;

export type { OwnerSource, LiveJobOwner };

/** One active, non-root server-account link to a member. */
export interface AccountRecord {
  member_id: number;
  link_id: number;
  display_name: string | null;
}

/** Everything needed to attribute a host's jobs without further DB access. */
export interface HostOwnership {
  host: string;
  instance: string;
  /** container id (lowercase) -> resolved owner */
  bindings: Map<string, ContainerOwner>;
  /** server username -> account link */
  accounts: Map<string, AccountRecord>;
  /**
   * Earliest wall-clock (ms) at which any currently-attributable link expires,
   * or `Infinity` when nothing expires. The cache uses this to reject a hit that
   * would carry an attribution past its exact `expires_at` mid-TTL.
   */
  expiresAt: number;
}

export function emptyOwnership(host = '', instance = ''): HostOwnership {
  return { host, instance, bindings: new Map(), accounts: new Map(), expiresAt: Infinity };
}

/**
 * Resolve one job's owner from a pre-loaded {@link HostOwnership}.
 *
 * Container jobs are attributed by the full container id only. Native processes
 * are attributed by the exact, non-root server account. An unreadable cgroup
 * (`unresolved`/`unsupported`) is never treated as native — it might be a
 * container we cannot see — and root is never attributed to a person.
 */
export function resolveJobOwner(job: LiveJob, ownership: HostOwnership): LiveJobOwner {
  const containerId = job.container_id ? job.container_id.toLowerCase() : undefined;
  if (containerId) {
    const owner = ownership.bindings.get(containerId);
    return owner ? { ...owner } : { source: 'unclaimed' };
  }
  // No full container id. A Docker / unreadable / unsupported cgroup might be a
  // container we cannot name, so it must never fall back to process-account
  // attribution. Only a confirmed native (`host`) process may be a person.
  if (
    job.container_state === 'docker'
    || job.container_state === 'unresolved'
    || job.container_state === 'unsupported'
  ) {
    return { source: 'unknown' };
  }
  const user = job.user;
  if (!user || user === 'root') return { source: 'unknown' };
  const account = ownership.accounts.get(user);
  if (account) {
    return {
      source: 'account',
      member_id: account.member_id,
      link_id: account.link_id,
      display_name: account.display_name ?? undefined,
      account: user,
    };
  }
  return { source: 'unclaimed' };
}

interface BindingRow {
  id: number;
  container_id: unknown;
  kind: unknown;
  member_id: unknown;
  link_id: unknown;
  account: unknown;
  display_name: unknown;
  link_row_id: unknown;
  link_host: unknown;
  link_username: unknown;
  link_member_id: unknown;
  link_status: unknown;
  link_disabled_at: unknown;
  link_expires_at: unknown;
  member_status: unknown;
  member_display_name: unknown;
  account_present: unknown;
}

/** Parse an ISO-ish `expires_at` to epoch ms, or `Infinity` when unbounded. */
function expiryMs(value: unknown): number {
  if (value === null || value === undefined) return Infinity;
  const at = Date.parse(String(value));
  return Number.isFinite(at) ? at : Infinity;
}

interface LoadedAccounts {
  accounts: Map<string, AccountRecord>;
  /** Earliest expiry among the included links (ms), or `Infinity`. */
  expiresAt: number;
}

/**
 * Active, non-root native server accounts on one host.
 *
 * The link must be `auto`/`confirmed`, not disabled, not expired, belong to an
 * active member, **and** still exist in the host's user snapshot (joined on
 * `(host_name, username)`). A link whose account vanished from the latest host
 * scan is never attributed, even before its row is cleaned up.
 */
function activeAccountLinks(
  db: SqliteDatabase, host: string, nowMs: number,
): LoadedAccounts {
  const accounts = new Map<string, AccountRecord>();
  let expiresAt = Infinity;
  const rows = db.prepare(
    `SELECT l.id AS link_id, l.username, l.member_id, l.status, l.disabled_at, l.expires_at,
            m.status AS member_status, m.display_name
       FROM server_account_links l
       JOIN members m ON m.id = l.member_id
       JOIN host_user_snapshot s
         ON s.host_name = l.host_name AND s.username = l.username
      WHERE l.host_name = ? AND l.member_id IS NOT NULL`,
  ).all(host) as Array<Record<string, unknown>>;
  for (const row of rows) {
    const username = String(row['username'] ?? '').trim();
    const memberId = Number(row['member_id']);
    const status = String(row['status'] ?? '');
    if (username === '' || username === 'root') continue;
    if (!Number.isInteger(memberId) || memberId <= 0) continue;
    if (status !== 'auto' && status !== 'confirmed') continue;
    if (row['disabled_at'] !== null && row['disabled_at'] !== undefined) continue;
    if (String(row['member_status'] ?? '') !== 'active') continue;
    if (isExpired(row['expires_at'] == null ? null : String(row['expires_at']), nowMs)) continue;
    accounts.set(username, {
      member_id: memberId,
      link_id: Number(row['link_id']),
      display_name: row['display_name'] == null ? null : String(row['display_name']),
    });
    expiresAt = Math.min(expiresAt, expiryMs(row['expires_at']));
  }
  return { accounts, expiresAt };
}

interface LoadedBindings {
  bindings: Map<string, ContainerOwner>;
  /** Earliest expiry among the valid exclusive links (ms), or `Infinity`. */
  expiresAt: number;
}

function activeContainerBindings(
  db: SqliteDatabase, host: string, instance: string, nowMs: number,
): LoadedBindings {
  const resolved = new Map<string, ContainerOwner>();
  let expiresAt = Infinity;
  // Typed bulk active lookup scoped by exact host + machine instance. No
  // `SELECT *`, no blank instance: an unknown instance cannot be matched.
  const rows = db.prepare(
    `SELECT b.id, b.container_id, b.kind, b.member_id, b.link_id, b.account, b.display_name,
            l.id AS link_row_id, l.host_name AS link_host, l.username AS link_username,
            l.member_id AS link_member_id, l.status AS link_status, l.disabled_at AS link_disabled_at,
            l.expires_at AS link_expires_at,
            m.status AS member_status, m.display_name AS member_display_name,
            EXISTS (
              SELECT 1 FROM host_user_snapshot s
               WHERE s.host_name = b.host_name AND s.username = l.username
            ) AS account_present
       FROM container_bindings b
       LEFT JOIN server_account_links l ON l.id = b.link_id
       LEFT JOIN members m ON m.id = b.member_id
      WHERE b.host_name = ? AND b.host_instance = ? AND b.ended_at IS NULL`,
  ).all(host, instance) as BindingRow[];

  for (const row of rows) {
    const containerId = normalizeContainerId(row.container_id);
    if (!containerId) continue;
    const bindingId = Number(row.id);
    const displayName = row.display_name == null ? undefined : String(row.display_name);
    if (resolved.has(containerId)) {
      // Should be impossible (unique active index); be conservative.
      resolved.set(containerId, { source: 'conflict', display_name: displayName, binding_id: bindingId });
      continue;
    }
    if (row.kind === 'shared') {
      resolved.set(containerId, { source: 'shared', display_name: displayName, binding_id: bindingId });
      continue;
    }
    const memberId = row.member_id == null ? null : Number(row.member_id);
    const linkUsername = row.link_username == null ? '' : String(row.link_username);
    const valid = memberId !== null && Number.isInteger(memberId) && memberId > 0
      && row.link_row_id != null
      && linkUsername !== '' && linkUsername !== 'root'
      && String(row.link_host ?? '') === host
      && Number(row.link_member_id) === memberId
      && (row.link_status === 'auto' || row.link_status === 'confirmed')
      && (row.link_disabled_at === null || row.link_disabled_at === undefined)
      && !isExpired(row.link_expires_at == null ? null : String(row.link_expires_at), nowMs)
      && String(row.member_status ?? '') === 'active'
      && Number(row.account_present) === 1
      && (row.account == null || String(row.account) === linkUsername);
    if (valid) {
      resolved.set(containerId, {
        source: 'container',
        member_id: memberId as number,
        link_id: row.link_id == null ? undefined : Number(row.link_id),
        display_name: (row.member_display_name == null ? displayName : String(row.member_display_name)),
        account: linkUsername,
        binding_id: bindingId,
      });
      expiresAt = Math.min(expiresAt, expiryMs(row.link_expires_at));
    } else {
      resolved.set(containerId, { source: 'conflict', display_name: displayName, binding_id: bindingId });
    }
  }
  return { bindings: resolved, expiresAt };
}

/**
 * Load the resolved container bindings and active account links for one host.
 * When the machine instance is unknown we deliberately do **not** attribute
 * containers: the binding key is the instance hash, so guessing would mis-attach
 * one member's work after a host rebuild.
 */
export function loadOwnership(
  db: SqliteDatabase, host: string, instance: string, nowMs: number = Date.now(),
): HostOwnership {
  const ownership = emptyOwnership(host, instance);
  try {
    const loaded = activeAccountLinks(db, host, nowMs);
    ownership.accounts = loaded.accounts;
    ownership.expiresAt = Math.min(ownership.expiresAt, loaded.expiresAt);
  } catch {
    // server_account_links / members / host_user_snapshot unavailable ->
    // no account attribution.
  }
  if (instance && instance.trim() !== '') {
    try {
      const loaded = activeContainerBindings(db, host, instance.trim(), nowMs);
      ownership.bindings = loaded.bindings;
      ownership.expiresAt = Math.min(ownership.expiresAt, loaded.expiresAt);
    } catch {
      // container_bindings unavailable -> every container resolves as unclaimed.
    }
  }
  return ownership;
}

interface CacheEntry {
  at: number;
  data: HostOwnership;
  changes: number;
}

/**
 * Per-host ownership cache. A cache hit still checks the database's global
 * `total_changes()` counter (one cheap in-memory aggregate) so any write — a
 * revoke, transfer, account disable — invalidates on the next access without
 * waiting for a TTL. TTL is only a safety net. Attribution itself is pure and
 * in-memory, never per PID.
 */
export class OwnershipIndex {
  private readonly cache = new Map<string, CacheEntry>();

  constructor(private readonly db: SqliteDatabase | null, private readonly ttlMs = 30_000) {}

  private changes(): number {
    if (!this.db) return 0;
    try {
      const row = this.db.prepare('SELECT total_changes() AS n').get() as { n?: number } | undefined;
      return Number(row?.n ?? 0);
    } catch {
      return 0;
    }
  }

  ownership(host: string, instance: string, now = Date.now()): HostOwnership {
    const key = `${host}\u0000${instance}`;
    const hit = this.cache.get(key);
    // A hit is only valid while inside the TTL, unchanged by any write, and not
    // yet past the earliest `expires_at` recorded for an attributable link. The
    // last check is what stops a cached attribution outliving its exact expiry
    // when the expiry falls *between* two reads inside a single TTL window.
    if (
      hit
      && now - hit.at < this.ttlMs
      && now < hit.data.expiresAt
      && this.changes() === hit.changes
    ) {
      return hit.data;
    }
    const changes = this.changes();
    const data = this.db ? loadOwnership(this.db, host, instance, now) : emptyOwnership(host, instance);
    this.cache.set(key, { at: now, data, changes });
    return data;
  }

  invalidate(host?: string): void {
    if (!host) {
      this.cache.clear();
      return;
    }
    const prefix = `${host}\u0000`;
    for (const key of [...this.cache.keys()]) {
      if (key.startsWith(prefix)) this.cache.delete(key);
    }
  }
}

const indexes = new WeakMap<object, OwnershipIndex>();

/** Shared ownership cache per database handle (single-process server). */
export function getOwnershipIndex(db: SqliteDatabase): OwnershipIndex {
  const key = db as unknown as object;
  let index = indexes.get(key);
  if (!index) {
    index = new OwnershipIndex(db);
    indexes.set(key, index);
  }
  return index;
}

/** Attribution convenience for callers that only have one job. */
export function resolveJobOwnerWith(
  db: SqliteDatabase, host: string, instance: string, job: LiveJob, now = Date.now(),
): LiveJobOwner {
  return resolveJobOwner(job, getOwnershipIndex(db).ownership(host, instance, now));
}
