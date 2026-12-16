/**
 * Docker container ownership bindings and member claim/release requests.
 *
 * A *binding* says "this member (or this shared team contact) is responsible for
 * this one running Docker container". The fact source is the read-only SSH probe
 * (see `runtime/container-catalog`); this module only stores the platform-side
 * ownership that an admin grants or a member requests and an admin approves.
 *
 * Identity is deliberately strict:
 *  - a binding is keyed by the stable machine instance hash + the full 64-char
 *    container id — never by name, short id or GPU index;
 *  - an exclusive binding only attributes work while its member is active and
 *    its server-account link is still valid (auto/confirmed, not disabled, not
 *    expired, still owned by that same member). Anything else degrades to
 *    `conflict`, so a disabled/expired/transferred account instantly stops the
 *    personal attribution without deleting the audit trail;
 *  - shared containers expose only a contact name and never attribute a person.
 *
 * Bindings grant *no* server login, terminal, container-control or host access.
 */
import { nowIsoUtc } from './time';

type SqliteDatabase = import('better-sqlite3').Database;

export type ContainerBindingKind = 'exclusive' | 'shared';
export type ContainerOwnerSource =
  | 'container'
  | 'shared'
  | 'unclaimed'
  | 'conflict'
  | 'unknown';
export type ContainerClaimKind = 'claim' | 'release';
export type ContainerClaimStatus = 'pending' | 'approved' | 'rejected' | 'withdrawn';

/** How one container resolves to a laboratory identity. */
export interface ContainerOwner {
  source: ContainerOwnerSource;
  member_id?: number;
  link_id?: number;
  display_name?: string;
  account?: string;
  binding_id?: number;
}

export interface ContainerBindingRow {
  id: number;
  host_name: string;
  host_instance: string;
  container_id: string;
  container_name: string | null;
  kind: ContainerBindingKind;
  member_id: number | null;
  link_id: number | null;
  account: string | null;
  display_name: string | null;
  reason: string | null;
  created_by: string | null;
  created_at: string;
  started_at: string;
  ended_at: string | null;
  ended_by: string | null;
  end_reason: string | null;
}

export interface ContainerClaimRow {
  id: number;
  member_id: number;
  display_name: string | null;
  host_name: string;
  host_instance: string;
  container_id: string;
  container_name: string | null;
  kind: ContainerClaimKind;
  binding_id: number | null;
  link_id: number | null;
  account: string | null;
  reason: string | null;
  status: ContainerClaimStatus;
  created_at: string;
  created_by: string | null;
  handled_at: string | null;
  handled_by: string | null;
  handle_note: string | null;
}

export type ContainerErrorCode =
  | 'not_found'
  | 'invalid_input'
  | 'invalid_container'
  | 'invalid_account'
  | 'invalid_member'
  | 'invalid_binding'
  | 'duplicate_pending'
  | 'already_handled'
  | 'conflict'
  | 'forbidden';

export class ContainerError extends Error {
  readonly code: ContainerErrorCode;
  constructor(code: ContainerErrorCode, message: string) {
    super(message);
    this.name = 'ContainerError';
    this.code = code;
  }
}

const CONTAINER_ID_RE = /^[0-9a-f]{64}$/;

/** Normalise + validate a full 64-char Docker container id (lowercased). */
export function normalizeContainerId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const id = value.trim().toLowerCase();
  return CONTAINER_ID_RE.test(id) ? id : null;
}

/** The short (12-char) reference shown to administrators. */
export function containerRef(containerId: string): string {
  return containerId.slice(0, 12);
}

function requireContainerId(value: unknown): string {
  const id = normalizeContainerId(value);
  if (id === null) {
    throw new ContainerError('invalid_container', '容器 ID 必须为完整的 64 位十六进制字符串');
  }
  return id;
}

function requireText(value: unknown, label: string, max = 128): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text === '' || text.length > max) {
    throw new ContainerError('invalid_input', `${label}不能为空且不超过 ${max} 个字符`);
  }
  return text;
}

function optionalText(value: unknown, max = 500): string | null {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text === '' ? null : text.slice(0, max);
}

/** True when an ISO-ish `expires_at` value is at or before `nowMs`. */
export function isExpired(expiresAt: string | null, nowMs: number = Date.now()): boolean {
  if (!expiresAt) return false;
  const at = Date.parse(expiresAt);
  return Number.isFinite(at) ? at <= nowMs : false;
}

interface LinkRow {
  id: number;
  host_name: string;
  username: string;
  member_id: number | null;
  status: string;
  disabled_at: string | null;
  expires_at: string | null;
  display_name: string | null;
  member_status: string | null;
  account: string | null;
}

/** Loads an account link joined with its member (or `null`). */
function loadLink(db: SqliteDatabase, linkId: number): LinkRow | null {
  const row = db.prepare(
    `SELECT l.id, l.host_name, l.username, l.member_id, l.status, l.disabled_at, l.expires_at,
            m.display_name, m.status AS member_status, l.username AS account
       FROM server_account_links l
       LEFT JOIN members m ON m.id = l.member_id
      WHERE l.id = ?`,
  ).get(linkId) as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    id: Number(row['id']),
    host_name: String(row['host_name']),
    username: String(row['username']),
    member_id: row['member_id'] == null ? null : Number(row['member_id']),
    status: String(row['status'] ?? ''),
    disabled_at: row['disabled_at'] == null ? null : String(row['disabled_at']),
    expires_at: row['expires_at'] == null ? null : String(row['expires_at']),
    display_name: row['display_name'] == null ? null : String(row['display_name']),
    member_status: row['member_status'] == null ? null : String(row['member_status']),
    account: row['account'] == null ? null : String(row['account']),
  };
}

/** True when a link is presently usable for personal attribution. */
function linkUsable(link: LinkRow | null, nowMs: number): boolean {
  if (!link) return false;
  if (link.member_id === null || link.member_id === undefined) return false;
  if (link.member_status !== 'active') return false;
  if (link.status !== 'auto' && link.status !== 'confirmed') return false;
  if (link.disabled_at !== null) return false;
  if (isExpired(link.expires_at, nowMs)) return false;
  return true;
}

/**
 * True when the server account still exists on the host.
 *
 * A host only becomes authoritative once it has *any* `host_user_snapshot`
 * rows. Before the first user scan we cannot judge disappearance, so we treat
 * the account as present (avoids degrading every binding on a fresh install).
 * Once a baseline exists, a link whose username is gone from the latest
 * snapshot is treated as disappeared and is filtered out of owner attribution.
 */
export function accountPresent(db: SqliteDatabase, hostName: string, username: string): boolean {
  const host = String(hostName ?? '').trim();
  const user = String(username ?? '').trim();
  if (host === '' || user === '') return false;
  const baseline = db.prepare(
    'SELECT 1 FROM host_user_snapshot WHERE host_name = ? LIMIT 1',
  ).get(host);
  if (!baseline) return true;
  return db.prepare(
    'SELECT 1 FROM host_user_snapshot WHERE host_name = ? AND username = ? LIMIT 1',
  ).get(host, user) !== undefined;
}

/** Full "is this link still usable for ownership" check used by every write. */
function linkActive(db: SqliteDatabase, link: LinkRow | null, nowMs: number): boolean {
  return linkUsable(link, nowMs) && accountPresent(db, link?.host_name ?? '', link?.username ?? '');
}

/**
 * Validate that `linkId` is an active, non-expired server account owned by
 * `memberId` on `hostName` (and still present on the host). Throws a
 * {@link ContainerError} otherwise. Callers use this *before* any catalog
 * lookup so a member cannot probe another host's container names.
 */
export function assertMemberLinkOnHost(
  db: SqliteDatabase,
  memberId: number,
  linkId: number,
  hostName: string,
): { linkId: number; account: string; displayName: string | null } {
  const host = String(hostName ?? '').trim();
  const member = Number.isInteger(memberId)
    ? db.prepare('SELECT status FROM members WHERE id = ?').get(memberId) as { status?: string } | undefined
    : undefined;
  if (!member || member.status !== 'active') {
    throw new ContainerError('invalid_member', '成员不存在或已禁用');
  }
  const link = Number.isInteger(linkId) && linkId > 0 ? loadLink(db, linkId) : null;
  if (!link || link.member_id !== memberId || link.host_name !== host) {
    throw new ContainerError('invalid_account', '该账号不属于本人或该主机');
  }
  if (!linkActive(db, link, Date.now())) {
    throw new ContainerError('invalid_account', '该账号未激活、已过期或已在主机上消失');
  }
  return { linkId: link.id, account: link.username, displayName: link.display_name };
}

function decodeBinding(row: Record<string, unknown>): ContainerBindingRow {
  const kind: ContainerBindingKind = row['kind'] === 'shared' ? 'shared' : 'exclusive';
  return {
    id: Number(row['id']),
    host_name: String(row['host_name'] ?? ''),
    host_instance: String(row['host_instance'] ?? ''),
    container_id: String(row['container_id'] ?? ''),
    container_name: row['container_name'] == null ? null : String(row['container_name']),
    kind,
    member_id: row['member_id'] == null ? null : Number(row['member_id']),
    link_id: row['link_id'] == null ? null : Number(row['link_id']),
    account: row['account'] == null ? null : String(row['account']),
    display_name: row['display_name'] == null ? null : String(row['display_name']),
    reason: row['reason'] == null ? null : String(row['reason']),
    created_by: row['created_by'] == null ? null : String(row['created_by']),
    created_at: String(row['created_at'] ?? ''),
    started_at: String(row['started_at'] ?? ''),
    ended_at: row['ended_at'] == null ? null : String(row['ended_at']),
    ended_by: row['ended_by'] == null ? null : String(row['ended_by']),
    end_reason: row['end_reason'] == null ? null : String(row['end_reason']),
  };
}

function decodeClaim(row: Record<string, unknown>): ContainerClaimRow {
  const kind: ContainerClaimKind = row['kind'] === 'release' ? 'release' : 'claim';
  const status = String(row['status'] ?? 'pending') as ContainerClaimStatus;
  return {
    id: Number(row['id']),
    member_id: Number(row['member_id']),
    display_name: row['display_name'] == null ? null : String(row['display_name']),
    host_name: String(row['host_name'] ?? ''),
    host_instance: String(row['host_instance'] ?? ''),
    container_id: String(row['container_id'] ?? ''),
    container_name: row['container_name'] == null ? null : String(row['container_name']),
    kind,
    binding_id: row['binding_id'] == null ? null : Number(row['binding_id']),
    link_id: row['link_id'] == null ? null : Number(row['link_id']),
    account: row['account'] == null ? null : String(row['account']),
    reason: row['reason'] == null ? null : String(row['reason']),
    status,
    created_at: String(row['created_at'] ?? ''),
    created_by: row['created_by'] == null ? null : String(row['created_by']),
    handled_at: row['handled_at'] == null ? null : String(row['handled_at']),
    handled_by: row['handled_by'] == null ? null : String(row['handled_by']),
    handle_note: row['handle_note'] == null ? null : String(row['handle_note']),
  };
}

// ---------------------------------------------------------------------------
// Resolution (used by telemetry / wall / desktop attribution)
// ---------------------------------------------------------------------------

/**
 * Resolve the owner of a container for a given host instance.
 *
 * Returns `unclaimed` when no active binding exists, `shared` for a shared
 * binding, `container` for a valid exclusive binding, and `conflict` when a
 * binding exists but its member or account link is no longer valid. `unknown`
 * is returned when the instance or container id cannot be trusted.
 */
export function resolveContainerOwner(
  db: SqliteDatabase,
  host: string,
  instance: string,
  containerId: string,
): ContainerOwner {
  const id = normalizeContainerId(containerId);
  const machine = typeof instance === 'string' ? instance.trim() : '';
  const hostName = typeof host === 'string' ? host.trim() : '';
  if (id === null || machine === '' || hostName === '') {
    return { source: 'unknown' };
  }
  const row = db.prepare(
    `SELECT * FROM container_bindings
      WHERE host_name = ? AND host_instance = ? AND container_id = ? AND ended_at IS NULL
      LIMIT 1`,
  ).get(hostName, machine, id) as Record<string, unknown> | undefined;
  if (!row) {
    return { source: 'unclaimed' };
  }
  const binding = decodeBinding(row);
  if (binding.kind === 'shared') {
    return {
      source: 'shared',
      display_name: binding.display_name ?? undefined,
      binding_id: binding.id,
    };
  }
  const link = binding.link_id === null ? null : loadLink(db, binding.link_id);
  const nowMs = Date.now();
  if (
    link !== null
    && linkActive(db, link, nowMs)
    && link.host_name === binding.host_name
    && link.member_id === binding.member_id
    && (binding.account === null || binding.account === link.username)
  ) {
    return {
      source: 'container',
      member_id: binding.member_id ?? undefined,
      link_id: binding.link_id ?? undefined,
      display_name: link.display_name ?? binding.display_name ?? undefined,
      account: link.username,
      binding_id: binding.id,
    };
  }
  return {
    source: 'conflict',
    display_name: binding.display_name ?? undefined,
    binding_id: binding.id,
  };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export interface HostAccountOption {
  link_id: number;
  member_id: number;
  display_name: string;
  account: string;
  host: string;
}

/** Active, non-expired account links on one host (admin container page). */
export function listHostAccounts(db: SqliteDatabase, hostName: string): HostAccountOption[] {
  const host = String(hostName ?? '').trim();
  if (host === '') return [];
  const rows = db.prepare(
    `SELECT l.id AS link_id, l.member_id, m.display_name, l.username AS account, l.host_name AS host,
            l.expires_at
       FROM server_account_links l JOIN members m ON m.id = l.member_id
      WHERE l.host_name = ? AND l.status IN ('auto','confirmed')
        AND l.member_id IS NOT NULL AND l.disabled_at IS NULL AND m.status = 'active'
      ORDER BY m.display_name COLLATE NOCASE, l.username`,
  ).all(host) as Array<Record<string, unknown>>;
  const nowMs = Date.now();
  return rows
    .filter((row) => !isExpired(row['expires_at'] == null ? null : String(row['expires_at']), nowMs))
    .filter((row) => accountPresent(db, host, String(row['account'] ?? '')))
    .map((row) => ({
      link_id: Number(row['link_id']),
      member_id: Number(row['member_id']),
      display_name: String(row['display_name'] ?? ''),
      account: String(row['account'] ?? ''),
      host: String(row['host'] ?? host),
    }));
}

/** Active bindings for one host (optionally restricted to one instance). */
export function listActiveBindings(
  db: SqliteDatabase,
  hostName: string,
  instance?: string,
): ContainerBindingRow[] {
  const host = String(hostName ?? '').trim();
  if (host === '') return [];
  const machine = typeof instance === 'string' ? instance.trim() : '';
  const rows = (machine !== ''
    ? db.prepare(
      `SELECT * FROM container_bindings
        WHERE host_name = ? AND host_instance = ? AND ended_at IS NULL
        ORDER BY container_id`,
    ).all(host, machine)
    : db.prepare(
      `SELECT * FROM container_bindings
        WHERE host_name = ? AND ended_at IS NULL
        ORDER BY container_id`,
    ).all(host)) as Array<Record<string, unknown>>;
  return rows.map(decodeBinding);
}

export function getBinding(db: SqliteDatabase, bindingId: number): ContainerBindingRow | null {
  const row = db.prepare('SELECT * FROM container_bindings WHERE id = ?').get(bindingId) as
    | Record<string, unknown>
    | undefined;
  return row ? decodeBinding(row) : null;
}

// ---------------------------------------------------------------------------
// Admin direct bind / revoke
// ---------------------------------------------------------------------------

export interface CreateBindingInput {
  hostName: string;
  hostInstance: string;
  containerId: string;
  containerName?: string | null;
  kind: ContainerBindingKind;
  /** Required for `exclusive`; ignored for `shared`. */
  linkId?: number | null;
  /** Required for `shared` (the contact person/team shown in the UI). */
  displayName?: string | null;
  reason?: unknown;
  createdBy?: string | null;
  /** End the currently active binding first (an explicit, atomic transfer). */
  replace?: boolean;
  /**
   * When `replace` is set, the caller must name the exact binding it observed,
   * so a concurrent change cannot be silently overwritten.
   */
  expectedBindingId?: number | null;
}

export function createBinding(
  db: SqliteDatabase,
  input: CreateBindingInput,
): ContainerBindingRow {
  const hostName = requireText(input.hostName, '主机名');
  const hostInstance = requireText(input.hostInstance, '主机实例');
  const containerId = requireContainerId(input.containerId);
  const kind: ContainerBindingKind = input.kind === 'shared' ? 'shared' : 'exclusive';
  const containerName = optionalText(input.containerName, 200);
  const reason = optionalText(input.reason, 500);
  const at = nowIsoUtc();

  let memberId: number | null = null;
  let linkId: number | null = null;
  let account: string | null = null;
  let displayName: string | null = null;

  if (kind === 'exclusive') {
    const id = Number(input.linkId);
    if (!Number.isInteger(id) || id <= 0) {
      throw new ContainerError('invalid_account', '请选择要绑定的有效服务器账号');
    }
    const link = loadLink(db, id);
    if (!linkActive(db, link, Date.now()) || link === null) {
      throw new ContainerError('invalid_account', '该服务器账号未激活、已过期或不属于有效成员');
    }
    if (link.host_name !== hostName) {
      throw new ContainerError('invalid_account', '账号不属于该主机');
    }
    memberId = link.member_id;
    linkId = link.id;
    account = link.username;
    displayName = link.display_name;
  } else {
    displayName = optionalText(input.displayName, 128);
    if (displayName === null) {
      throw new ContainerError('invalid_input', '共享容器需要填写联系人');
    }
  }

  const tx = db.transaction((): ContainerBindingRow => {
    const existing = db.prepare(
      `SELECT id FROM container_bindings
        WHERE host_name = ? AND host_instance = ? AND container_id = ? AND ended_at IS NULL`,
    ).get(hostName, hostInstance, containerId) as { id?: number } | undefined;
    if (existing) {
      if (input.replace !== true) {
        throw new ContainerError('conflict', '该容器已有有效绑定，请先解绑或使用转移');
      }
      const expected = Number(input.expectedBindingId);
      if (!Number.isInteger(expected) || expected <= 0) {
        throw new ContainerError('invalid_input', '转移绑定需要提供当前绑定的标识');
      }
      if (expected !== existing.id) {
        throw new ContainerError('conflict', '该容器的绑定已被更改，请刷新后重试');
      }
      db.prepare(
        `UPDATE container_bindings
            SET ended_at = ?, ended_by = ?, end_reason = 'replaced'
          WHERE id = ? AND ended_at IS NULL`,
      ).run(at, input.createdBy ?? null, existing.id);
    } else if (input.replace === true) {
      throw new ContainerError('conflict', '该容器当前没有可替换的绑定，请刷新后重试');
    }
    const info = db.prepare(
      `INSERT INTO container_bindings
         (host_name, host_instance, container_id, container_name, kind, member_id, link_id,
          account, display_name, reason, created_by, created_at, started_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      hostName, hostInstance, containerId, containerName, kind, memberId, linkId,
      account, displayName, reason, input.createdBy ?? null, at, at,
    );
    // A direct admin binding supersedes any member requests for the container.
    db.prepare(
      `UPDATE container_claims
          SET status = 'rejected', handled_at = ?, handled_by = ?, handle_note = '管理员直接绑定'
        WHERE host_name = ? AND host_instance = ? AND container_id = ? AND status = 'pending'`,
    ).run(at, input.createdBy ?? null, hostName, hostInstance, containerId);
    return getBinding(db, Number(info.lastInsertRowid)) as ContainerBindingRow;
  });
  try {
    return tx();
  } catch (error) {
    if (error instanceof ContainerError) throw error;
    if (error instanceof Error && /UNIQUE|constraint/i.test(error.message)) {
      throw new ContainerError('conflict', '该容器已有有效绑定');
    }
    throw error;
  }
}

export function revokeBinding(
  db: SqliteDatabase,
  bindingId: number,
  actor: string | null,
  reason?: unknown,
): ContainerBindingRow {
  const binding = getBinding(db, bindingId);
  if (!binding) throw new ContainerError('not_found', '绑定不存在');
  if (binding.ended_at !== null) {
    throw new ContainerError('already_handled', '该绑定已结束');
  }
  const at = nowIsoUtc();
  db.prepare(
    `UPDATE container_bindings
        SET ended_at = ?, ended_by = ?, end_reason = ?
      WHERE id = ? AND ended_at IS NULL`,
  ).run(at, actor, optionalText(reason, 500) ?? 'revoked', bindingId);
  return getBinding(db, bindingId) as ContainerBindingRow;
}

// ---------------------------------------------------------------------------
// Member claims
// ---------------------------------------------------------------------------

export interface CreateClaimInput {
  memberId: number;
  hostName: string;
  hostInstance: string;
  containerId: string;
  containerName?: string | null;
  linkId: number;
  reason?: unknown;
  createdBy?: string | null;
}

export function createContainerClaim(
  db: SqliteDatabase,
  input: CreateClaimInput,
): ContainerClaimRow {
  const hostName = requireText(input.hostName, '主机名');
  const hostInstance = requireText(input.hostInstance, '主机实例');
  const containerId = requireContainerId(input.containerId);
  const memberId = Number(input.memberId);
  if (!Number.isInteger(memberId) || memberId <= 0) {
    throw new ContainerError('invalid_member', '成员身份无效');
  }
  const linkId = Number(input.linkId);
  if (!Number.isInteger(linkId) || linkId <= 0) {
    throw new ContainerError('invalid_account', '请选择本人已关联的服务器账号');
  }
  // Member/link/host validation (raises before any catalog work upstream).
  assertMemberLinkOnHost(db, memberId, linkId, hostName);
  const existing = db.prepare(
    `SELECT id FROM container_claims
      WHERE host_name = ? AND host_instance = ? AND container_id = ? AND member_id = ?
        AND status = 'pending'`,
  ).get(hostName, hostInstance, containerId, memberId) as { id?: number } | undefined;
  if (existing) {
    throw new ContainerError('duplicate_pending', '已有相同的待处理申请');
  }
  const at = nowIsoUtc();
  const info = db.prepare(
    `INSERT INTO container_claims
       (member_id, host_name, host_instance, container_id, container_name, kind, link_id,
        reason, status, created_at, created_by)
     VALUES (?, ?, ?, ?, ?, 'claim', ?, ?, 'pending', ?, ?)`,
  ).run(
    memberId, hostName, hostInstance, containerId, optionalText(input.containerName, 200),
    linkId, optionalText(input.reason, 500), at, input.createdBy ?? null,
  );
  return getClaim(db, Number(info.lastInsertRowid)) as ContainerClaimRow;
}

export function createReleaseClaim(
  db: SqliteDatabase,
  input: { memberId: number; bindingId: number; reason?: unknown; createdBy?: string | null },
): ContainerClaimRow {
  const memberId = Number(input.memberId);
  if (!Number.isInteger(memberId) || memberId <= 0) {
    throw new ContainerError('invalid_member', '成员身份无效');
  }
  const bindingId = Number(input.bindingId);
  if (!Number.isInteger(bindingId) || bindingId <= 0) {
    throw new ContainerError('invalid_binding', '请选择要解绑的容器');
  }
  const binding = getBinding(db, bindingId);
  if (!binding || binding.ended_at !== null) {
    throw new ContainerError('invalid_binding', '该绑定不存在或已结束');
  }
  if (binding.member_id !== memberId) {
    throw new ContainerError('forbidden', '只能申请解绑本人负责的容器');
  }
  const existing = db.prepare(
    `SELECT id FROM container_claims
      WHERE host_name = ? AND host_instance = ? AND container_id = ? AND member_id = ?
        AND status = 'pending'`,
  ).get(binding.host_name, binding.host_instance, binding.container_id, memberId) as { id?: number } | undefined;
  if (existing) {
    throw new ContainerError('duplicate_pending', '已有相同的待处理申请');
  }
  const at = nowIsoUtc();
  const info = db.prepare(
    `INSERT INTO container_claims
       (member_id, host_name, host_instance, container_id, container_name, kind, binding_id,
        reason, status, created_at, created_by)
     VALUES (?, ?, ?, ?, ?, 'release', ?, ?, 'pending', ?, ?)`,
  ).run(
    memberId, binding.host_name, binding.host_instance, binding.container_id, binding.container_name,
    binding.id, optionalText(input.reason, 500), at, input.createdBy ?? null,
  );
  return getClaim(db, Number(info.lastInsertRowid)) as ContainerClaimRow;
}

const CLAIM_SELECT = `SELECT c.*, m.display_name, l.username AS account
  FROM container_claims c
  LEFT JOIN members m ON m.id = c.member_id
  LEFT JOIN server_account_links l ON l.id = c.link_id`;

export function getClaim(db: SqliteDatabase, id: number): ContainerClaimRow | null {
  const row = db.prepare(`${CLAIM_SELECT} WHERE c.id = ?`).get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? decodeClaim(row) : null;
}

export interface ListClaimsOptions {
  status?: ContainerClaimStatus | 'all';
  host?: string;
  memberId?: number;
}

export function listClaims(
  db: SqliteDatabase,
  options: ListClaimsOptions = {},
): ContainerClaimRow[] {
  const clauses: string[] = [];
  const values: Array<string | number> = [];
  const status = options.status ?? 'pending';
  if (status !== 'all') {
    clauses.push('c.status = ?');
    values.push(status);
  }
  if (options.host !== undefined && options.host.trim() !== '') {
    clauses.push('c.host_name = ?');
    values.push(options.host.trim());
  }
  if (options.memberId !== undefined) {
    clauses.push('c.member_id = ?');
    values.push(options.memberId);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db.prepare(
    `${CLAIM_SELECT} ${where}
      ORDER BY CASE c.status WHEN 'pending' THEN 0 ELSE 1 END, c.created_at DESC, c.id DESC`,
  ).all(...values) as Array<Record<string, unknown>>;
  return rows.map(decodeClaim);
}

export interface ApproveClaimOptions {
  note?: unknown;
  /**
   * The container's *live* name resolved from a fresh catalog snapshot. The
   * caller must confirm the full container id still exists before approving; an
   * empty catalog (Docker unreadable) must never approve a new binding.
   */
  currentName?: string | null;
}

/**
 * Idempotent re-check for an already-approved claim. Returns the claim only
 * while its outcome still holds; otherwise raises `conflict` so a retry cannot
 * falsely report success after a revoke/transfer.
 */
function verifyApprovedClaim(db: SqliteDatabase, claim: ContainerClaimRow): ContainerClaimRow {
  if (claim.kind === 'release') {
    const binding = claim.binding_id === null ? null : getBinding(db, claim.binding_id);
    if (binding && binding.ended_at === null) {
      throw new ContainerError('conflict', '解绑审批已通过但绑定仍存在，状态不一致');
    }
    return claim;
  }
  const active = db.prepare(
    `SELECT * FROM container_bindings
      WHERE host_name = ? AND host_instance = ? AND container_id = ? AND ended_at IS NULL`,
  ).get(claim.host_name, claim.host_instance, claim.container_id) as Record<string, unknown> | undefined;
  const binding = active ? decodeBinding(active) : null;
  if (!binding || binding.member_id !== claim.member_id || binding.kind !== 'exclusive') {
    throw new ContainerError('conflict', '该申请对应的绑定已变更，请刷新查看最新状态');
  }
  return claim;
}

export function approveClaim(
  db: SqliteDatabase,
  claimId: number,
  actor: string | null,
  options: ApproveClaimOptions = {},
): ContainerClaimRow {
  const claim = getClaim(db, claimId);
  if (!claim) throw new ContainerError('not_found', '申请不存在');
  if (claim.status === 'approved') {
    // Idempotent ONLY while the approved outcome still holds; if the binding was
    // revoked/reassigned since, a retry must fail rather than lie about state.
    return verifyApprovedClaim(db, claim);
  }
  if (claim.status !== 'pending') {
    throw new ContainerError('already_handled', '该申请已处理');
  }

  const nowMs = Date.now();
  const at = nowIsoUtc();
  const note = optionalText(options.note, 500);

  const run = db.transaction((): ContainerClaimRow => {
    // Re-check the pending state inside the transaction so two concurrent
    // approvals cannot both act.
    const fresh = db.prepare('SELECT status FROM container_claims WHERE id = ?').get(claimId) as
      | { status?: string }
      | undefined;
    if (!fresh || fresh.status !== 'pending') {
      throw new ContainerError('already_handled', '该申请已处理');
    }

    if (claim.kind === 'release') {
      return approveReleaseClaimTx(db, claim, actor, note, at);
    }

    // --- claim ---
    const member = db.prepare('SELECT status FROM members WHERE id = ?').get(claim.member_id) as
      | { status?: string }
      | undefined;
    if (!member || member.status !== 'active') {
      throw new ContainerError('invalid_member', '成员不存在或已禁用');
    }
    const link = claim.link_id === null ? null : loadLink(db, claim.link_id);
    if (
      link === null
      || !linkActive(db, link, nowMs)
      || link.member_id !== claim.member_id
      || link.host_name !== claim.host_name
    ) {
      throw new ContainerError('invalid_account', '关联的服务器账号已失效，无法通过');
    }

    const active = db.prepare(
      `SELECT * FROM container_bindings
        WHERE host_name = ? AND host_instance = ? AND container_id = ? AND ended_at IS NULL`,
    ).get(claim.host_name, claim.host_instance, claim.container_id) as Record<string, unknown> | undefined;
    if (active) {
      const binding = decodeBinding(active);
      if (binding.member_id === claim.member_id && binding.kind === 'exclusive') {
        // Same member already owns it — treat as success and clear the claim.
        db.prepare(
          `UPDATE container_claims
              SET status = 'approved', handled_at = ?, handled_by = ?,
                  handle_note = ?, container_name = COALESCE(?, container_name)
            WHERE id = ?`,
        ).run(at, actor, note ?? '已绑定', options.currentName ?? null, claimId);
        return getClaim(db, claimId) as ContainerClaimRow;
      }
      throw new ContainerError('conflict', '该容器已被其他成员绑定');
    }

    const containerName = options.currentName ?? claim.container_name ?? null;
    db.prepare(
      `INSERT INTO container_bindings
         (host_name, host_instance, container_id, container_name, kind, member_id, link_id,
          account, display_name, reason, created_by, created_at, started_at)
       VALUES (?, ?, ?, ?, 'exclusive', ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      claim.host_name, claim.host_instance, claim.container_id, containerName,
      claim.member_id, claim.link_id, link.username, link.display_name,
      'claim_approved', actor, at, at,
    );

    // Any other pending claim for the same container loses the race.
    db.prepare(
      `UPDATE container_claims
          SET status = 'rejected', handled_at = ?, handled_by = ?, handle_note = '其他申请已通过'
        WHERE host_name = ? AND host_instance = ? AND container_id = ?
          AND status = 'pending' AND id <> ?`,
    ).run(at, actor, claim.host_name, claim.host_instance, claim.container_id, claimId);

    db.prepare(
      `UPDATE container_claims
          SET status = 'approved', handled_at = ?, handled_by = ?, handle_note = ?,
              container_name = COALESCE(?, container_name)
        WHERE id = ?`,
    ).run(at, actor, note, containerName, claimId);
    return getClaim(db, claimId) as ContainerClaimRow;
  });

  try {
    return run();
  } catch (error) {
    if (error instanceof ContainerError) throw error;
    if (error instanceof Error && /UNIQUE|constraint/i.test(error.message)) {
      throw new ContainerError('conflict', '该容器已被其他成员绑定');
    }
    throw error;
  }
}

/** Ends the binding referenced by an approved release claim (in-transaction). */
function approveReleaseClaimTx(
  db: SqliteDatabase,
  claim: ContainerClaimRow,
  actor: string | null,
  note: string | null,
  at: string,
): ContainerClaimRow {
  if (claim.binding_id !== null) {
    const binding = getBinding(db, claim.binding_id);
    if (binding && binding.ended_at === null) {
      db.prepare(
        `UPDATE container_bindings
            SET ended_at = ?, ended_by = ?, end_reason = 'release_approved'
          WHERE id = ? AND ended_at IS NULL`,
      ).run(at, actor, binding.id);
    }
  }
  db.prepare(
    `UPDATE container_claims
        SET status = 'approved', handled_at = ?, handled_by = ?, handle_note = ?
      WHERE id = ?`,
  ).run(at, actor, note, claim.id);
  return getClaim(db, claim.id) as ContainerClaimRow;
}

export function rejectClaim(
  db: SqliteDatabase,
  claimId: number,
  actor: string | null,
  note?: unknown,
): ContainerClaimRow {
  const claim = getClaim(db, claimId);
  if (!claim) throw new ContainerError('not_found', '申请不存在');
  if (claim.status !== 'pending') {
    throw new ContainerError('already_handled', '该申请已处理');
  }
  const at = nowIsoUtc();
  db.prepare(
    `UPDATE container_claims
        SET status = 'rejected', handled_at = ?, handled_by = ?, handle_note = ?
      WHERE id = ? AND status = 'pending'`,
  ).run(at, actor, optionalText(note, 500), claimId);
  return getClaim(db, claimId) as ContainerClaimRow;
}

export function withdrawClaim(
  db: SqliteDatabase,
  claimId: number,
  memberId: number,
  note?: unknown,
): ContainerClaimRow {
  const claim = getClaim(db, claimId);
  if (!claim) throw new ContainerError('not_found', '申请不存在');
  if (claim.member_id !== memberId) {
    throw new ContainerError('forbidden', '只能撤回本人的申请');
  }
  if (claim.status !== 'pending') {
    throw new ContainerError('already_handled', '该申请已处理');
  }
  const at = nowIsoUtc();
  db.prepare(
    `UPDATE container_claims
        SET status = 'withdrawn', handled_at = ?, handled_by = ?, handle_note = ?
      WHERE id = ? AND status = 'pending'`,
  ).run(at, null, optionalText(note, 500) ?? '本人撤回', claimId);
  return getClaim(db, claimId) as ContainerClaimRow;
}

// ---------------------------------------------------------------------------
// Member self-service view
// ---------------------------------------------------------------------------

export interface MyContainerItem {
  /** Active binding id (exposed as `binding_id`/`id` to the client). */
  id: number;
  host: string;
  /** Full container id — INTERNAL ONLY; the route must never serialise it. */
  container_id: string;
  container_ref: string;
  name: string | null;
  kind: ContainerBindingKind;
  account: string | null;
  display_name: string | null;
  started_at: string;
}

export interface MyContainersView {
  containers: MyContainerItem[];
  accounts: HostAccountOption[];
  claims: ContainerClaimRow[];
}

/** Everything one member sees under "我的容器". */
export function listMemberContainers(db: SqliteDatabase, memberId: number): MyContainersView {
  const bindings = db.prepare(
    `SELECT * FROM container_bindings
      WHERE member_id = ? AND ended_at IS NULL
      ORDER BY host_name, container_id`,
  ).all(memberId) as Array<Record<string, unknown>>;
  const containers: MyContainerItem[] = bindings.map((row) => {
    const binding = decodeBinding(row);
    return {
      id: binding.id,
      host: binding.host_name,
      container_id: binding.container_id,
      container_ref: containerRef(binding.container_id),
      name: binding.container_name,
      kind: binding.kind,
      account: binding.account,
      display_name: binding.display_name,
      started_at: binding.started_at,
    };
  });
  const accountRows = db.prepare(
    `SELECT l.id AS link_id, l.member_id, m.display_name, l.username AS account, l.host_name AS host,
            l.expires_at
       FROM server_account_links l JOIN members m ON m.id = l.member_id
      WHERE l.member_id = ? AND l.status IN ('auto','confirmed')
        AND l.disabled_at IS NULL AND m.status = 'active'
      ORDER BY l.host_name, l.username`,
  ).all(memberId) as Array<Record<string, unknown>>;
  const nowMs = Date.now();
  const accounts: HostAccountOption[] = accountRows
    .filter((row) => !isExpired(row['expires_at'] == null ? null : String(row['expires_at']), nowMs))
    .filter((row) => accountPresent(db, String(row['host'] ?? ''), String(row['account'] ?? '')))
    .map((row) => ({
      link_id: Number(row['link_id']),
      member_id: Number(row['member_id']),
      display_name: String(row['display_name'] ?? ''),
      account: String(row['account'] ?? ''),
      host: String(row['host'] ?? ''),
    }));
  const claims = listClaims(db, { memberId, status: 'all' });
  return { containers, accounts, claims };
}
