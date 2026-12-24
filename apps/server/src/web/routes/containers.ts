/**
 * Docker container ownership routes.
 *
 * Admin surface (all require the `admin` role through the global role gate):
 *   GET  /api/containers?host=…            live catalog + accounts + bindings
 *   POST /api/containers/bindings          direct bind / atomic transfer
 *   POST /api/containers/bindings/:id/revoke
 *   GET  /api/containers/claims            claim/release queue
 *   POST /api/containers/claims/:id/approve
 *   POST /api/containers/claims/:id/reject
 *
 * Member surface (self-scoped members, filtered to their own data):
 *   GET  /api/my/containers
 *   POST /api/my/container-claims          { kind:'claim'|'release', … }
 *   POST /api/my/container-claims/:id/withdraw
 *
 * The probe owns the *facts* (which containers run, which are on a GPU). This
 * route merges facts with stored ownership and never emits raw storage rows,
 * machine instances or full container ids — only the 12-char reference.
 */
import type { Express, Request, Response } from 'express';

import { recordAudit } from '../../storage/audit';
import {
  approveClaim,
  assertMemberLinkOnHost,
  ContainerError,
  containerRef,
  createBinding,
  createContainerClaim,
  createReleaseClaim,
  getClaim,
  listActiveBindings,
  listClaims,
  listHostAccounts,
  listMemberContainers,
  normalizeContainerId,
  rejectClaim,
  revokeBinding,
  withdrawClaim,
  type ContainerBindingRow,
  type ContainerClaimRow,
  type ContainerClaimStatus,
} from '../../storage/container-bindings';
import { ENDPOINTS } from './registry';

type SqliteDatabase = import('better-sqlite3').Database;

/** The subset of the telemetry worker's `ContainerSnapshot` this route needs. */
export interface ContainerCatalogEntry {
  id: string;
  name: string;
}

export interface ContainerSnapshotLike {
  instance: string;
  sampled_at: number;
  quality: 'ok' | 'error' | 'unsupported';
  containers: ContainerCatalogEntry[];
}

export interface ContainersRouteDeps {
  db: SqliteDatabase;
  appVersion?: string;
  /** Live container catalog provider (telemetry worker). Absent ⇒ unsupported. */
  getContainerSnapshot?: (host: string) => ContainerSnapshotLike | undefined;
  /** Full container ids currently seen on a GPU from the latest reliable sample. */
  getOnGpuContainers?: (host: string) => ReadonlySet<string>;
}

/** A catalog older than this (or from the future) must not authorise writes. */
const MAX_CATALOG_AGE_MS = 90_000;
const MAX_FUTURE_SKEW_MS = 5_000;
/** Sliding-window cap on member "exact lookup" attempts (anti-enumeration). */
const MEMBER_LOOKUP_LIMIT = 30;
const MEMBER_LOOKUP_WINDOW_MS = 60_000;

function routePath(template: string): string {
  return template.replace(/\{([a-z_]+)\}/g, ':$1');
}

function parseId(value: unknown): number | null {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function sessionOf(req: Request): { username?: string; member_id?: number | null } | null {
  return (req.app.locals['session']?.getSession?.(req) ?? null) as
    | { username?: string; member_id?: number | null }
    | null;
}

function actorOf(req: Request): string | null {
  return sessionOf(req)?.username ?? null;
}

function memberOf(req: Request): number | null {
  const raw = Number(sessionOf(req)?.member_id ?? req.apiToken?.member_id);
  return Number.isInteger(raw) && raw > 0 ? raw : null;
}

function errorStatus(code: ContainerError['code']): number {
  switch (code) {
    case 'not_found':
      return 404;
    case 'forbidden':
      return 403;
    case 'duplicate_pending':
    case 'already_handled':
    case 'conflict':
      return 409;
    default:
      return 400;
  }
}

function sendError(res: Response, error: unknown): boolean {
  if (error instanceof ContainerError) {
    res.status(errorStatus(error.code)).json({ error: error.code, message: error.message });
    return true;
  }
  return false;
}

/** A catalog snapshot is trustworthy only when fresh, complete and identified. */
function isFreshCatalog(snapshot: ContainerSnapshotLike | undefined, now = Date.now()): boolean {
  if (!snapshot || snapshot.quality !== 'ok') return false;
  if (!snapshot.instance || snapshot.instance.trim() === '') return false;
  if (!Number.isFinite(snapshot.sampled_at) || snapshot.sampled_at <= 0) return false;
  if (snapshot.sampled_at > now + MAX_FUTURE_SKEW_MS) return false;
  return now - snapshot.sampled_at <= MAX_CATALOG_AGE_MS;
}

/**
 * Admin lookup: the reference must be an unambiguous id prefix of at least 12
 * hex chars. No name fallback — a name is display-only and never a key.
 */
function findAdminContainer(
  snapshot: ContainerSnapshotLike,
  ref: unknown,
): ContainerCatalogEntry | null {
  const raw = typeof ref === 'string' ? ref.trim().toLowerCase() : '';
  if (!/^[0-9a-f]{12,64}$/.test(raw)) return null;
  const matches = snapshot.containers.filter((entry) =>
    String(entry.id).toLowerCase().startsWith(raw),
  );
  return matches.length === 1 ? matches[0] : null;
}

/**
 * Member lookup: an exact name, the full id, or a unique id prefix of at least
 * 12 hex chars. A one- or two-char prefix can never match, so a member cannot
 * enumerate containers by guessing.
 */
function findMemberContainer(
  snapshot: ContainerSnapshotLike,
  input: unknown,
): ContainerCatalogEntry | null {
  const raw = typeof input === 'string' ? input.trim() : '';
  if (raw === '') return null;
  const lowered = raw.toLowerCase();
  if (/^[0-9a-f]{12,64}$/.test(lowered)) {
    const matches = snapshot.containers.filter((entry) =>
      String(entry.id).toLowerCase().startsWith(lowered),
    );
    if (matches.length === 1) return matches[0];
  }
  const byName = snapshot.containers.filter((entry) => entry.name === raw);
  return byName.length === 1 ? byName[0] : null;
}

/** Safe binding projection for the client (no instance / full id / internals). */
function bindingItem(binding: ContainerBindingRow): {
  id: number;
  kind: 'exclusive' | 'shared';
  display_name: string | null;
  account: string | null;
  link_id: number | null;
} {
  return {
    id: binding.id,
    kind: binding.kind,
    display_name: binding.display_name,
    account: binding.account,
    link_id: binding.link_id,
  };
}

/** Mutation-friendly binding projection (same safe fields plus run metadata). */
function bindingDto(binding: ContainerBindingRow): Record<string, unknown> {
  return {
    id: binding.id,
    host: binding.host_name,
    kind: binding.kind,
    display_name: binding.display_name,
    account: binding.account,
    link_id: binding.link_id,
    container_ref: containerRef(binding.container_id),
    name: binding.container_name,
    started_at: binding.started_at,
    ended_at: binding.ended_at,
  };
}

/** Public claim shape: host_name/container_name are mapped to host/name. */
function claimItem(claim: ContainerClaimRow): Record<string, unknown> {
  return {
    id: claim.id,
    host: claim.host_name,
    name: claim.container_name ?? '',
    account: claim.account,
    display_name: claim.display_name ?? '',
    kind: claim.kind,
    status: claim.status,
    reason: claim.reason,
    created_at: claim.created_at,
    member_id: claim.member_id,
    container_ref: containerRef(claim.container_id),
    binding_id: claim.binding_id ?? undefined,
    link_id: claim.link_id,
  };
}

export function registerContainersRoutes(app: Express, deps: ContainersRouteDeps): void {
  const db = deps.db;
  const claimLookups = new Map<number, number[]>();

  const snapshotFor = (host: string): ContainerSnapshotLike | undefined => {
    if (!deps.getContainerSnapshot) return undefined;
    try {
      return deps.getContainerSnapshot(host);
    } catch {
      return undefined;
    }
  };

  const onGpuFor = (host: string): ReadonlySet<string> => {
    try {
      return deps.getOnGpuContainers?.(host) ?? new Set<string>();
    } catch {
      return new Set<string>();
    }
  };

  const allowMemberLookup = (memberId: number): boolean => {
    const now = Date.now();
    const recent = (claimLookups.get(memberId) ?? []).filter((t) => now - t < MEMBER_LOOKUP_WINDOW_MS);
    if (recent.length >= MEMBER_LOOKUP_LIMIT) {
      claimLookups.set(memberId, recent);
      return false;
    }
    recent.push(now);
    claimLookups.set(memberId, recent);
    return true;
  };

  // --- admin: live container list merged with bindings ---------------------
  app.get(ENDPOINTS.api_containers, (req, res) => {
    const host = String(req.query['host'] ?? '').trim();
    if (host === '') {
      res.status(400).json({ error: 'invalid_host', message: '请选择主机' });
      return;
    }
    const snapshot = snapshotFor(host);
    const accounts = listHostAccounts(db, host);
    const bindings = listActiveBindings(db, host, snapshot?.instance);
    const byId = new Map<string, ContainerBindingRow>(
      bindings.map((binding) => [binding.container_id, binding] as const),
    );
    const onGpu = onGpuFor(host);
    const seen = new Set<string>();
    const containers: Array<Record<string, unknown>> = [];
    for (const entry of snapshot?.containers ?? []) {
      const id = normalizeContainerId(entry.id);
      if (id === null) continue;
      seen.add(id);
      const binding = byId.get(id);
      containers.push({
        host,
        container_ref: containerRef(id),
        name: entry.name,
        running: true,
        on_gpu: onGpu.has(id),
        binding: binding ? bindingItem(binding) : null,
      });
    }
    // Active bindings whose container is not in the live list are shown offline.
    for (const binding of bindings) {
      if (seen.has(binding.container_id)) continue;
      containers.push({
        host,
        container_ref: containerRef(binding.container_id),
        name: binding.container_name ?? containerRef(binding.container_id),
        running: false,
        on_gpu: false,
        binding: bindingItem(binding),
      });
    }
    res.json({
      containers,
      quality: snapshot?.quality ?? 'unsupported',
      sampled_at: snapshot?.sampled_at ?? 0,
      accounts,
    });
  });

  // --- admin: direct bind / atomic transfer -------------------------------
  app.post(ENDPOINTS.api_container_bindings, (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const host = String(body['host'] ?? '').trim();
    if (host === '') {
      res.status(400).json({ error: 'invalid_host', message: '请选择主机' });
      return;
    }
    const snapshot = snapshotFor(host);
    if (!isFreshCatalog(snapshot) || !snapshot) {
      res.status(409).json({
        error: 'catalog_unavailable',
        message: '当前容器清单不可用或已过期，已禁止变更绑定',
      });
      return;
    }
    const found = findAdminContainer(snapshot, body['container_ref']);
    if (!found) {
      res.status(409).json({ error: 'container_not_found', message: '容器引用不存在或不唯一' });
      return;
    }
    const kind = body['kind'] === 'shared' ? 'shared' : 'exclusive';
    const replace = body['replace'] === true;
    let expectedBindingId: number | null = null;
    if (replace) {
      expectedBindingId = parseId(body['expected_binding_id']);
      if (expectedBindingId === null) {
        res.status(400).json({ error: 'invalid_expected_binding', message: '转移绑定需要提供当前绑定标识' });
        return;
      }
    }
    try {
      const binding = createBinding(db, {
        hostName: host,
        hostInstance: snapshot.instance,
        containerId: found.id,
        containerName: found.name,
        kind,
        linkId: body['link_id'] === undefined ? null : Number(body['link_id']),
        displayName: typeof body['display_name'] === 'string' ? body['display_name'] : null,
        reason: body['reason'],
        createdBy: actorOf(req),
        replace,
        expectedBindingId,
      });
      recordAudit(db, {
        actor: actorOf(req),
        action: 'POST /api/containers/bindings',
        target: `${host}/${containerRef(found.id)}`,
        result: `ok id=${binding.id} kind=${binding.kind}`,
      });
      res.status(201).json({ ok: true, binding: bindingDto(binding) });
    } catch (error) {
      if (!sendError(res, error)) throw error;
    }
  });

  app.post(routePath(ENDPOINTS.api_container_binding_revoke), (req, res) => {
    const id = parseId(req.params['binding_id']);
    if (id === null) {
      res.status(400).json({ error: 'invalid_id' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      const binding = revokeBinding(db, id, actorOf(req), body['reason']);
      recordAudit(db, {
        actor: actorOf(req),
        action: 'POST /api/containers/bindings/:id/revoke',
        target: `binding:${id}`,
        result: 'ok',
      });
      res.json({ ok: true, binding: bindingDto(binding) });
    } catch (error) {
      if (!sendError(res, error)) throw error;
    }
  });

  // --- admin: claim queue --------------------------------------------------
  app.get(ENDPOINTS.api_container_claims, (req, res) => {
    const requested = String(req.query['status'] ?? 'pending');
    const allowed = new Set(['pending', 'approved', 'rejected', 'withdrawn', 'all']);
    const status = (allowed.has(requested) ? requested : 'pending') as ContainerClaimStatus | 'all';
    res.json({
      claims: listClaims(db, { status, host: String(req.query['host'] ?? '') }).map(claimItem),
    });
  });

  app.post(routePath(ENDPOINTS.api_container_claim_approve), (req, res) => {
    const id = parseId(req.params['claim_id']);
    if (id === null) {
      res.status(400).json({ error: 'invalid_id' });
      return;
    }
    const claim = getClaim(db, id);
    if (!claim) {
      res.status(404).json({ error: 'not_found', message: '申请不存在' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    let currentName: string | null = null;
    if (claim.kind === 'claim') {
      const snapshot = snapshotFor(claim.host_name);
      if (!isFreshCatalog(snapshot) || !snapshot) {
        res.status(409).json({
          error: 'catalog_unavailable',
          message: '当前容器清单不可用或已过期，无法完成审批',
        });
        return;
      }
      // A reinstalled/replaced host has a new instance hash: the old claim no
      // longer refers to a live machine and must be re-raised.
      if (!claim.host_instance || snapshot.instance !== claim.host_instance) {
        res.status(409).json({ error: 'host_instance_changed', message: '主机实例已变化，请重新提交认领' });
        return;
      }
      const found = snapshot.containers.find(
        (entry) => String(entry.id).toLowerCase() === claim.container_id.toLowerCase(),
      );
      if (!found) {
        res.status(409).json({ error: 'container_not_found', message: '容器已不在运行列表中' });
        return;
      }
      currentName = found.name;
    }
    try {
      const approved = approveClaim(db, id, actorOf(req), {
        note: body['reason'],
        currentName,
      });
      recordAudit(db, {
        actor: actorOf(req),
        action: 'POST /api/containers/claims/:id/approve',
        target: `claim:${id}`,
        result: `ok member=${approved.member_id}`,
      });
      res.json({ ok: true, claim: claimItem(approved) });
    } catch (error) {
      if (!sendError(res, error)) throw error;
    }
  });

  app.post(routePath(ENDPOINTS.api_container_claim_reject), (req, res) => {
    const id = parseId(req.params['claim_id']);
    if (id === null) {
      res.status(400).json({ error: 'invalid_id' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      const rejected = rejectClaim(db, id, actorOf(req), body['reason']);
      recordAudit(db, {
        actor: actorOf(req),
        action: 'POST /api/containers/claims/:id/reject',
        target: `claim:${id}`,
        result: 'ok',
      });
      res.json({ ok: true, claim: claimItem(rejected) });
    } catch (error) {
      if (!sendError(res, error)) throw error;
    }
  });

  // --- member: my containers ----------------------------------------------
  app.get(ENDPOINTS.api_my_containers, (req, res) => {
    const memberId = memberOf(req);
    if (memberId === null) {
      res.status(403).json({
        error: 'member_not_linked',
        message: '当前平台账号尚未关联实验室成员，请先在「账号设置」关联成员身份',
      });
      return;
    }
    const view = listMemberContainers(db, memberId);
    const snapshots = new Map<string, ContainerSnapshotLike | undefined>();
    const snapshotOf = (host: string): ContainerSnapshotLike | undefined => {
      if (!snapshots.has(host)) snapshots.set(host, snapshotFor(host));
      return snapshots.get(host);
    };
    const containers = view.containers.map((item) => {
      const snapshot = snapshotOf(item.host);
      const live = snapshot?.containers.find(
        (entry) => normalizeContainerId(entry.id) === item.container_id,
      );
      return {
        id: item.id,
        binding_id: item.id,
        host: item.host,
        container_ref: item.container_ref,
        name: live?.name ?? item.name,
        running: live !== undefined,
        kind: item.kind,
        account: item.account,
        display_name: item.display_name,
        started_at: item.started_at,
      };
    });

    // Live containers the member can pick from, restricted to the hosts where
    // they hold an active account. Only the 12-char reference, name and GPU hint
    // are exposed — never the full id or the host instance hash. Containers that
    // already have an active binding (anyone's) and this member's own pending
    // claim targets are left out so the list only offers claimable containers.
    const accountHosts = [...new Set(view.accounts.map((account) => account.host))].sort(
      (left, right) => left.localeCompare(right),
    );
    const available: Array<Record<string, unknown>> = [];
    const catalogs: Array<Record<string, unknown>> = [];
    for (const host of accountHosts) {
      const snapshot = snapshotOf(host);
      const fresh = isFreshCatalog(snapshot);
      catalogs.push({
        host,
        quality: snapshot?.quality ?? 'unsupported',
        sampled_at: snapshot?.sampled_at ?? 0,
        fresh,
      });
      if (!fresh || !snapshot) continue;
      const bound = new Set(
        listActiveBindings(db, host, snapshot.instance).map((binding) => binding.container_id),
      );
      const ownPending = new Set(
        view.claims
          .filter((claim) =>
            claim.kind === 'claim'
            && claim.status === 'pending'
            && claim.host_name === host
            && claim.host_instance === snapshot.instance)
          .map((claim) => claim.container_id),
      );
      const onGpu = onGpuFor(host);
      for (const entry of snapshot.containers) {
        const id = normalizeContainerId(entry.id);
        if (id === null || bound.has(id) || ownPending.has(id)) continue;
        available.push({
          host,
          container_ref: containerRef(id),
          name: entry.name,
          on_gpu: onGpu.has(id),
        });
      }
    }

    res.json({
      containers,
      accounts: view.accounts,
      claims: view.claims.map(claimItem),
      available,
      catalogs,
    });
  });

  app.post(ENDPOINTS.api_my_container_claims, (req, res) => {
    const memberId = memberOf(req);
    if (memberId === null) {
      res.status(403).json({
        error: 'member_not_linked',
        message: '当前平台账号尚未关联实验室成员，请先在「账号设置」关联成员身份',
      });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const kind = body['kind'] === 'release' ? 'release' : 'claim';
    try {
      if (kind === 'release') {
        const claim = createReleaseClaim(db, {
          memberId,
          bindingId: Number(body['binding_id']),
          reason: body['reason'],
          createdBy: actorOf(req),
        });
        recordAudit(db, {
          actor: actorOf(req),
          action: 'POST /api/my/container-claims',
          target: `release:${claim.binding_id}`,
          result: `ok id=${claim.id}`,
        });
        res.status(201).json({ ok: true, claim: claimItem(claim) });
        return;
      }

      const host = String(body['host'] ?? '').trim();
      if (host === '') {
        res.status(400).json({ error: 'invalid_host', message: '请选择主机' });
        return;
      }
      const linkId = Number(body['link_id']);
      // Validate the member + link + host BEFORE touching the catalog, so a
      // member can never probe another host's container names.
      assertMemberLinkOnHost(db, memberId, linkId, host);
      if (!allowMemberLookup(memberId)) {
        res.status(429).json({ error: 'rate_limited', message: '请求过于频繁，请稍后再试' });
        return;
      }
      const snapshot = snapshotFor(host);
      if (!isFreshCatalog(snapshot) || !snapshot) {
        res.status(409).json({
          error: 'catalog_unavailable',
          message: '当前容器清单不可用或已过期，请稍后再试',
        });
        return;
      }
      const found = findMemberContainer(snapshot, body['name']);
      if (!found) {
        res.status(409).json({
          error: 'container_not_found',
          message: '未找到该容器，请填写准确的容器名或完整/12位以上 ID',
        });
        return;
      }
      const claim = createContainerClaim(db, {
        memberId,
        hostName: host,
        hostInstance: snapshot.instance,
        containerId: found.id,
        containerName: found.name,
        linkId,
        reason: body['reason'],
        createdBy: actorOf(req),
      });
      recordAudit(db, {
        actor: actorOf(req),
        action: 'POST /api/my/container-claims',
        target: `${host}/${containerRef(found.id)}`,
        result: `ok id=${claim.id}`,
      });
      res.status(201).json({ ok: true, claim: claimItem(claim) });
    } catch (error) {
      if (!sendError(res, error)) throw error;
    }
  });

  app.post(routePath(ENDPOINTS.api_my_container_claim_withdraw), (req, res) => {
    const memberId = memberOf(req);
    if (memberId === null) {
      res.status(403).json({
        error: 'member_not_linked',
        message: '当前平台账号尚未关联实验室成员，请先在「账号设置」关联成员身份',
      });
      return;
    }
    const id = parseId(req.params['claim_id']);
    if (id === null) {
      res.status(400).json({ error: 'invalid_id' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      const claim = withdrawClaim(db, id, memberId, body['reason']);
      recordAudit(db, {
        actor: actorOf(req),
        action: 'POST /api/my/container-claims/:id/withdraw',
        target: `claim:${id}`,
        result: 'ok',
      });
      res.json({ ok: true, claim: claimItem(claim) });
    } catch (error) {
      if (!sendError(res, error)) throw error;
    }
  });
}
