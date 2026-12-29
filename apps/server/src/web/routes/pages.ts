/**
 * Lightweight pages — the Express equivalent of
 * `servermanage/web/routes/pages.py` (P2 Task 16).
 *
 * Registers the same five GET endpoints with the same template context keys:
 *
 *   GET /compute            compute summary page (`compute.html`)
 *   GET /api/compute        the same summary as JSON
 *   GET /my                 "my account" page (`my.html`)
 *   GET /api/my/summary     my-account summary as JSON
 *   GET /terminal           SSH terminal shell (`terminal.html`)
 *
 * The Python oracle builds its payloads with `compute_mod.build_compute_summary`
 * and `_core._build_my_summary`. The compute builder is ported
 * (`collect/compute.ts`) and {@link defaultBuildComputeSummary} delegates to it,
 * so the fallback matches the composition-root builder field for field. The
 * my-account builder is still injectable through {@link PagesRouteDeps} and its
 * default stays the documented empty structure (never fabricated).
 *
 * The middleware chain (setup / CSRF / auth / user-mode) is installed by
 * `createWebApp`; this module only registers handlers.
 */
import type { Express } from 'express';

import { buildComputeSummary } from '../../collect/compute';
import type { AppConfig } from '../../config/config';
import { loadEffectiveSettings } from '../../config/service';
import { getAllHostSnapshots } from '../../storage/hosts';
import { changeReservation, ReservationError, reservations } from '../../storage/gpu-reservations';
import { listSilences } from '../../storage/alerts';
import { getLatestGpuInventoryByHost } from '../../storage/inventory';
import {
  addUsernameAliases,
  createMember,
  getMember,
  MembersError,
  parseUsernameList,
  reconcileMemberLinks,
  updateMember,
} from '../../storage/members';
import { atLeast, getWebUser, isScope, ROLES, type Role, type Scope, updateWebUser, verifyWebUser, WebUsersError } from '../../auth/users';
import { memberJobHistory } from '../../runtime/live-stats';
import {
  ApiTokenError,
  createApiToken,
  listMemberApiTokens,
  revokeMemberApiToken,
} from '../../storage/api-tokens';
import { recordAudit } from '../../storage/audit';
import {
  createLinkRequest,
  LinkRequestError,
  listLinkRequests,
  listMemberLinks,
} from '../../storage/account-link-requests';
import { createTemplating, type Templating } from '../templating';
import { buildMyAccountsPayload, type MyAccountContext } from './users';
import { ENDPOINTS } from './registry';
import { canUseTerminal } from '../middleware/authorize';
import { requestHostScope } from '../host-scope';

type SqliteDatabase = import('better-sqlite3').Database;
type Obj = Record<string, unknown>;

/** `_view_mode`: the effective dashboard mode (`admin` unless explicitly `user`). */
function readViewMode(db: SqliteDatabase): string {
  const settings = loadEffectiveSettings(db);
  const monitoring = asObj(settings.monitoring);
  return monitoring.mode === 'user' ? 'user' : 'admin';
}

/** `_member_account`: the configured member account (empty when unset). */
function readMemberAccount(db: SqliteDatabase): string {
  const settings = loadEffectiveSettings(db);
  const monitoring = asObj(settings.monitoring);
  const member = monitoring.member_account;
  return typeof member === 'string' ? member : '';
}

/** Resolve the signed-in platform user to a laboratory member. */
function readRequestMember(
  db: SqliteDatabase,
  req: import('express').Request,
): MyAccountContext & { member: string } {
  const session = req.app.locals['session']?.getSession?.(req) as
    | { member_id?: number | null }
    | null
    | undefined;
  const memberId = Number(session?.member_id);
  if (Number.isInteger(memberId) && memberId > 0) {
    const row = getMember(db, memberId);
    return {
      memberId,
      memberName: row?.display_name ?? '',
      member: row?.display_name ?? '',
    };
  }
  const fallback = readMemberAccount(db);
  return { memberId: null, memberName: fallback, member: fallback };
}

/** True when the process is the local desktop client (`SERVERMONITOR_DESKTOP`). */
function isDesktopMode(): boolean {
  return process.env.SERVERMONITOR_DESKTOP === '1';
}

/** Narrow an unknown value to a plain object. */
function asObj(value: unknown): Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Obj)
    : {};
}

/**
 * Default compute summary builder.
 *
 * Delegates to the migrated `collect/compute.ts` builder (the same one the
 * composition root injects), so the A100/H100 spec table, tiers and totals are
 * identical whether the route runs with injected deps or these defaults. Server
 * labels are mapped like `composition.ts` (`host` → `address`).
 */
export function defaultBuildComputeSummary(
  db: SqliteDatabase,
  config: AppConfig,
): unknown {
  const names = new Set(config.servers.map((server) => server.name));
  const snapshots = getAllHostSnapshots(db).filter((snapshot) => names.has(snapshot.host_name));
  return buildComputeSummary(snapshots, {
    inventory: getLatestGpuInventoryByHost(db, [...names]),
    servers: config.servers.map((server) => ({
      name: server.name,
      address: server.host,
      group: server.group,
    })),
  });
}

/**
 * Default my-account summary builder.
 *
 * Delegates to {@link buildMyAccountsPayload}, the Node port of
 * `_build_my_summary` (`servermanage/web/routes/_core.py:1669`): it filters the
 * user-monitoring payload down to the signed-in member's accounts.
 */
export function defaultBuildMySummary(
  db: SqliteDatabase,
  config: AppConfig,
  context: MyAccountContext = {},
): Obj {
  return buildMyAccountsPayload({ db, config, ...context });
}

/** Sorted unique configured host names (names only — no addresses or metrics). */
export function configuredHostNames(config: Pick<AppConfig, 'servers'>): string[] {
  const names = new Set<string>();
  for (const server of config.servers ?? []) {
    const name = String(server?.name ?? '').trim();
    if (name !== '') names.add(name);
  }
  return [...names].sort((left, right) => left.localeCompare(right));
}

/** Injected dependencies. Only `db` + `config` are required. */
export interface PagesRouteDeps {
  /** Open SQLite handle (snapshots + settings). */
  db: SqliteDatabase;
  /** Resolved runtime config (servers, app version, paths). */
  config: AppConfig;
  /** Pre-built templating bundle (defaults to a fresh one). */
  templating?: Templating;
  /** `APP_VERSION` used by the templating bundle when `templating` is absent. */
  appVersion?: string;
  /**
   * Compute-summary builder. Defaults to {@link defaultBuildComputeSummary},
   * which delegates to the migrated `collect/compute.ts` module.
   */
  buildComputeSummary?: (db: SqliteDatabase, config: AppConfig) => unknown;
  /**
   * My-account summary builder. Defaults to {@link defaultBuildMySummary}.
   * The Python `_core._build_my_summary` is not ported yet.
   */
  buildMySummary?: (db: SqliteDatabase, config: AppConfig, context?: MyAccountContext) => unknown;
}

/**
 * Registers the compute / my / terminal pages and their JSON APIs on `app`.
 *
 * @param app  Express application (middleware chain already installed).
 * @param deps Open DB handle, resolved config and optional builder/templating
 *             overrides.
 */
export function registerPagesRoutes(app: Express, deps: PagesRouteDeps): void {
  const { db, config } = deps;
  const templating = deps.templating ?? createTemplating({ appVersion: deps.appVersion });
  const buildCompute = deps.buildComputeSummary ?? defaultBuildComputeSummary;
  const buildMy = deps.buildMySummary ?? defaultBuildMySummary;

  const computeSummary = (): unknown => buildCompute(db, config);

  app.get(ENDPOINTS.compute_page, (_req, res) => {
    templating.renderPage(res, 'compute.html', {
      active_page: 'compute',
      summary: computeSummary(),
    });
  });

  app.get(ENDPOINTS.api_compute, (_req, res) => {
    res.json(computeSummary());
  });

  app.get(ENDPOINTS.audit_page, (_req, res) => {
    templating.renderPage(res, 'audit.html', { active_page: 'audit' });
  });

  app.get(ENDPOINTS.my_page, (req, res) => {
    const context = readRequestMember(db, req);
    templating.renderPage(res, 'my.html', {
      active_page: 'my',
      member: context.member,
      mode: readViewMode(db),
    });
  });

  app.get(ENDPOINTS.api_my_summary, (req, res) => {
    const context = readRequestMember(db, req);
    const payload = buildMy(db, config, context) as Obj;
    if (context.memberId && req.query.jobs === '1' && Array.isArray(payload.hosts)) {
      payload.reservations = reservations(db, config, context.memberId, Date.now(), app.locals.eventBus?.live);
      const recent = db.prepare(`SELECT pid, first_seen, last_seen, ended, peak_mb FROM live_job_history
        WHERE host=? AND account=? AND last_seen>=? ORDER BY last_seen DESC LIMIT 10`);
      const since = Date.now() - 30 * 86400000;
      const silences = listSilences(db, { activeOnly: true, now: new Date() });
      const memberHistory = memberJobHistory(db, context.memberId!, Date.now());
      const hosts = payload.hosts as Array<Obj & { name: string; recent_jobs?: Array<Record<string, unknown>> }>;
      const seen = new Map<string, Record<string, unknown>>();
      for (const host of hosts) {
        const group = config.servers.find(server => server.name === host.name)?.group || '未分组';
        host.silenced = silences.some(entry => entry.scope_type === 'all' || (entry.scope_type === 'host' && entry.scope === host.name)
          || (entry.scope_type === 'group' && entry.scope === group));
        const account = asObj(host['account']);
        const username = String(account['username'] ?? '');
        if (username) host.recent_jobs = recent.all(host.name, username, since) as Array<Record<string, unknown>>;
        for (const job of host.recent_jobs ?? []) {
          seen.set(`${host.name}/${job.pid}/${job.first_seen}`, { ...job, host: host.name });
        }
      }
      // Container-owned jobs (root account) are invisible to the per-account
      // history query above, so merge the member's ownership segments.
      for (const row of memberHistory) {
        const key = `${row.host}/${row.pid}/${row.first_seen}`;
        if (seen.has(key)) continue;
        seen.set(key, { host: row.host, pid: row.pid, first_seen: row.first_seen, last_seen: row.last_seen, ended: row.ended, peak_mb: row.peak_mb });
      }
      for (const entry of hosts) {
        entry.recent_jobs = [...(seen.values() as unknown as Iterable<Record<string, unknown>>)]
          .filter(job => job.host === entry.name)
          .sort((left, right) => Number(right.last_seen) - Number(left.last_seen))
          .slice(0, 10);
      }
    }
    res.json(payload);
  });

  const sessionOf = (req: import('express').Request): {
    getSession(request: unknown): Record<string, unknown> | null;
    setSession(res: import('express').Response, data: Record<string, unknown>): void;
  } | undefined => req.app.locals['session'] as never;

  app.get(ENDPOINTS.api_my_profile, (req, res) => {
    const data = sessionOf(req)?.getSession(req) ?? null;
    const userId = Number(data?.['user_id']);
    if (!Number.isInteger(userId) || userId <= 0) {
      res.status(403).json({ error: 'platform_account_required' });
      return;
    }
    const user = getWebUser(db, userId);
    if (!user) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const member = user.member_id === null ? null : getMember(db, user.member_id);
    res.json({
      username: user.username,
      role: user.role,
      member_id: user.member_id,
      display_name: member?.display_name ?? user.username,
      email: member?.email ?? '',
      student_id: member?.student_id ?? '',
      research_group: member?.research_group ?? '',
      cohort: member?.cohort ?? '',
      identity: member?.identity ?? '',
    });
  });

  app.post(ENDPOINTS.api_my_member, (req, res) => {
    const session = sessionOf(req);
    const data = session?.getSession(req) ?? null;
    const userId = Number(data?.['user_id']);
    const user = Number.isInteger(userId) && userId > 0 ? getWebUser(db, userId) : null;
    if (!user || !session || !data) {
      res.status(403).json({ error: 'platform_account_required', message: '需要平台账号登录后才能关联成员' });
      return;
    }
    if (user.member_id !== null) {
      res.status(409).json({ error: 'already_linked', message: '当前平台账号已关联实验室成员' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      const result = db.transaction(() => {
        let memberId: number;
        if (body['member_id'] !== undefined && body['member_id'] !== null && body['member_id'] !== '') {
          if (user.role !== 'admin') {
            throw new WebUsersError('invalid_member', '只有管理员可直接关联已有实验室成员');
          }
          const targetId = Number(body['member_id']);
          if (!Number.isInteger(targetId) || targetId <= 0) {
            throw new WebUsersError('invalid_member', '无效的成员 ID');
          }
          const existing = getMember(db, targetId);
          if (!existing) {
            throw new WebUsersError('invalid_member', '目标实验室成员不存在');
          }
          memberId = existing.id;
        } else {
          const displayName = typeof body['display_name'] === 'string' && body['display_name'].trim() !== ''
            ? body['display_name'].trim()
            : user.username;
          const member = createMember(db, {
            displayName,
            email: body['email'],
            studentId: body['student_id'],
            identity: body['identity'],
            cohort: body['cohort'],
            researchGroup: body['research_group'],
            note: body['note'],
          });
          memberId = member.id;
          const serverNames = parseUsernameList(body['server_usernames'] ?? body['server_username']);
          if (serverNames.length > 0) {
            addUsernameAliases(db, memberId, serverNames);
          }
        }
        const updatedUser = updateWebUser(db, user.id, { memberId });
        reconcileMemberLinks(db);
        const member = getMember(db, memberId);
        return { updatedUser, member };
      })();

      // Refresh the signed session cookie in-place so the user immediately sees
      // their new `member_id` across /api/my/* without having to re-login.
      session.setSession(res, {
        ...data,
        member_id: result.updatedUser.member_id,
        session_version: result.updatedUser.session_version,
      });
      recordAudit(db, {
        actor: user.username,
        action: 'POST /api/my/member',
        target: `member:${result.updatedUser.member_id}`,
        result: 'ok',
      });
      res.status(201).json({
        ok: true,
        member_id: result.updatedUser.member_id,
        member: result.member,
      });
    } catch (error) {
      if (error instanceof WebUsersError || error instanceof MembersError) {
        const status = error.code === 'member_already_bound' || error.code === 'duplicate_alias' ? 409 : 400;
        res.status(status).json({ error: error.code, message: error.message });
        return;
      }
      throw error;
    }
  });

  app.patch(ENDPOINTS.api_my_profile, (req, res) => {
    const data = sessionOf(req)?.getSession(req) ?? null;
    const userId = Number(data?.['user_id']);
    const user = Number.isInteger(userId) && userId > 0 ? getWebUser(db, userId) : null;
    if (!user) {
      res.status(403).json({ error: 'platform_account_required' });
      return;
    }
    if (user.member_id === null) {
      res.status(400).json({ error: 'member_not_linked' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      updateMember(db, user.member_id, {
        email: typeof body['email'] === 'string' ? body['email'] : undefined,
        studentId: typeof body['student_id'] === 'string' ? body['student_id'] : undefined,
        actor: user.username,
      });
      reconcileMemberLinks(db);
    } catch (error) {
      if (error instanceof MembersError) {
        res.status(400).json({ error: error.code, message: error.message });
        return;
      }
      throw error;
    }
    res.json({ ok: true });
  });

  app.post(ENDPOINTS.api_my_change_password, (req, res) => {
    const session = sessionOf(req);
    const data = session?.getSession(req) ?? null;
    const userId = Number(data?.['user_id']);
    const user = Number.isInteger(userId) && userId > 0 ? getWebUser(db, userId) : null;
    if (!user || !session) {
      res.status(403).json({ error: 'platform_account_required' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const current = typeof body['current_password'] === 'string' ? body['current_password'] : '';
    const newPassword = body['new_password'];
    if (typeof newPassword !== 'string' || newPassword.length < 8) {
      res.status(400).json({ error: 'invalid_password', message: '新密码长度至少 8 位' });
      return;
    }
    if (!verifyWebUser(db, user.username, current)) {
      res.status(400).json({ error: 'current_password_incorrect', message: '当前密码错误' });
      return;
    }
    const updated = updateWebUser(db, user.id, { password: newPassword });
    session.setSession(res, { ...data, session_version: updated.session_version });
    res.json({ ok: true });
  });

  app.get(ENDPOINTS.api_my_export, (req, res) => {
    const context = readRequestMember(db, req);
    const payload = buildMy(db, config, context) as {
      hosts?: Array<Record<string, unknown>>;
    };
    const rows: string[][] = [['主机', '地址', '状态', '服务器账号', '账号状态', '家目录字节', '/data 字节', '问题']];
    for (const host of payload.hosts ?? []) {
      const account = asObj(host['account']);
      const issues = Array.isArray(account['issues']) ? account['issues'].join(';') : '';
      rows.push([
        String(host['name'] ?? ''),
        String(host['address'] ?? ''),
        String(host['status'] ?? ''),
        String(account['username'] ?? ''),
        String(account['state'] ?? ''),
        String(account['home_size_bytes'] ?? ''),
        String(account['data_size_bytes'] ?? ''),
        issues,
      ]);
    }
    const csvCell = (value: string): string => {
      const neutralized = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
      return `"${neutralized.replace(/"/g, '""')}"`;
    };
    const csv = rows.map((row) => row.map(csvCell).join(',')).join('\r\n');
    const stamp = new Date().toISOString().slice(0, 10);
    res
      .type('text/csv; charset=utf-8')
      .set('Content-Disposition', `attachment; filename="my-servers-${stamp}.csv"`)
      .send(`\ufeff${csv}\r\n`);
  });

  /** Self-service: the member's own platform login + bound server accounts. */
  const requireLinkedMember = (
    req: import('express').Request,
    res: import('express').Response,
  ): { user: NonNullable<ReturnType<typeof getWebUser>>; memberId: number } | null => {
    const data = sessionOf(req)?.getSession(req) ?? null;
    const userId = Number(data?.['user_id']);
    const user = Number.isInteger(userId) && userId > 0 ? getWebUser(db, userId) : null;
    if (!user) {
      res.status(403).json({ error: 'platform_account_required' });
      return null;
    }
    if (user.member_id === null) {
      res.status(400).json({ error: 'member_not_linked', message: '当前平台账号尚未关联实验室成员' });
      return null;
    }
    return { user, memberId: user.member_id };
  };

  app.post(ENDPOINTS.api_my_reservations, (req, res) => {
    const context = requireLinkedMember(req, res);
    if (!context) return;
    try {
      res.json(changeReservation(db, config, context.memberId, req.body ?? {}, app.locals.eventBus?.live));
    } catch (error) {
      if (!(error instanceof ReservationError)) throw error;
      res.status(error.status).json({ error: 'reservation_failed', message: error.message });
    }
  });

  app.get(ENDPOINTS.api_my_links, (req, res) => {
    const context = requireLinkedMember(req, res);
    if (!context) return;
    const links = listMemberLinks(db, context.memberId).map((link) => ({
      id: link.id,
      host_name: link.host_name,
      username: link.username,
      status: link.status,
      source: link.source,
      expires_at: link.expires_at,
      disabled_at: link.disabled_at,
      disabled_reason: link.disabled_reason,
      last_seen_at: link.last_seen_at,
    }));
    res.json({
      platform: {
        username: context.user.username,
        role: context.user.role,
        disabled: context.user.disabled !== 0,
        expires_at: context.user.expires_at,
      },
      server: links,
      // Configured host names only, so even a member with no bound hosts yet
      // can choose hosts to request binding for without exposing fleet details.
      available_hosts: configuredHostNames(config),
    });
  });

  app.get(ENDPOINTS.api_my_link_requests, (req, res) => {
    const context = requireLinkedMember(req, res);
    if (!context) return;
    const status = typeof req.query['status'] === 'string' ? (req.query['status'] as string) : 'all';
    const allowed = ['pending', 'approved', 'rejected', 'all'];
    res.json({
      requests: listLinkRequests(db, {
        memberId: context.memberId,
        status: allowed.includes(status) ? (status as 'pending' | 'approved' | 'rejected' | 'all') : 'all',
      }),
    });
  });

  app.post(ENDPOINTS.api_my_link_requests, (req, res) => {
    const context = requireLinkedMember(req, res);
    if (!context) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      const request = createLinkRequest(db, {
        memberId: context.memberId,
        hostName: body['host_name'],
        username: body['username'],
        note: body['note'],
        createdBy: context.user.username,
      });
      res.status(201).json({ ok: true, request });
    } catch (error) {
      if (error instanceof LinkRequestError) {
        res.status(error.code === 'duplicate_pending' ? 409 : 400).json({ error: error.code, message: error.message });
        return;
      }
      throw error;
    }
  });

  // --- personal API / MCP tokens (viewer + self, bound to current member) --
  const MAX_MEMBER_TOKENS = 10;

  app.get(ENDPOINTS.api_my_maintenance, (req, res) => {
    const scope = requestHostScope(db, req);
    const now = Date.now();
    const horizon = now + 24 * 60 * 60 * 1000;
    const visibleGroups = new Set<string>();
    for (const server of config.servers) {
      if (scope.all || scope.hosts.has(server.name)) {
        visibleGroups.add(server.group || '未分组');
      }
    }
    const windows = listSilences(db, { activeOnly: false })
      .filter((row) => {
        const starts = Date.parse(row.starts_at);
        const ends = Date.parse(row.ends_at);
        if (!Number.isFinite(starts) || !Number.isFinite(ends)) return false;
        if (ends <= now || starts > horizon) return false;
        if (row.scope_type === 'all') return true;
        if (scope.all) return true;
        if (row.scope_type === 'host') return Boolean(row.scope && scope.hosts.has(row.scope));
        if (row.scope_type === 'group') return Boolean(row.scope && visibleGroups.has(row.scope));
        return false;
      })
      .map((row) => ({
        id: row.id,
        scope_type: row.scope_type,
        scope: row.scope,
        starts_at: row.starts_at,
        ends_at: row.ends_at,
        reason: row.reason,
        active: Date.parse(row.starts_at) <= now,
      }))
      .sort((a, b) => Date.parse(a.starts_at) - Date.parse(b.starts_at));
    res.json({ windows });
  });

  const tokenLimitOf = (user: NonNullable<ReturnType<typeof getWebUser>>): {
    maxRole: Role;
    allowAllScope: boolean;
  } => ({
    maxRole: user.role,
    allowAllScope: user.scope === 'all' && user.role !== 'viewer',
  });

  app.get(ENDPOINTS.api_my_tokens, (req, res) => {
    const context = requireLinkedMember(req, res);
    if (!context) return;
    const limit = tokenLimitOf(context.user);
    res.json({
      tokens: listMemberApiTokens(db, context.memberId, limit),
      max_role: limit.maxRole,
      max_scope: limit.allowAllScope ? 'all' : 'self',
    });
  });

  app.post(ENDPOINTS.api_my_tokens, (req, res) => {
    const context = requireLinkedMember(req, res);
    if (!context) return;
    const limit = tokenLimitOf(context.user);
    const existing = listMemberApiTokens(db, context.memberId, limit);
    if (existing.length >= MAX_MEMBER_TOKENS) {
      res.status(409).json({
        error: 'token_limit_reached',
        message: `每位成员最多保留 ${MAX_MEMBER_TOKENS} 个个人令牌，请先吊销不再使用的令牌`,
      });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawRole = body['role'];
    const requestedRole: Role =
      rawRole === undefined || rawRole === null || rawRole === ''
        ? 'viewer'
        : (String(rawRole) as Role);
    if (!ROLES.includes(requestedRole)) {
      res.status(400).json({ error: 'invalid_role', message: '角色无效' });
      return;
    }
    if (!atLeast(limit.maxRole, requestedRole)) {
      res.status(403).json({ error: 'forbidden', message: '不能创建高于本人角色的令牌' });
      return;
    }
    const defaultScope: Scope =
      requestedRole === 'viewer' ? 'self' : (limit.allowAllScope ? 'all' : 'self');
    const rawScope = body['scope'];
    const requestedScope: Scope =
      rawScope === undefined || rawScope === null || rawScope === ''
        ? defaultScope
        : (String(rawScope) as Scope);
    if (!isScope(requestedScope)) {
      res.status(400).json({ error: 'invalid_scope', message: '可见范围无效' });
      return;
    }
    if (requestedRole === 'viewer' && requestedScope !== 'self') {
      res.status(400).json({ error: 'invalid_scope', message: 'viewer 角色令牌的可见范围必须为 self' });
      return;
    }
    if (requestedScope === 'all' && !limit.allowAllScope) {
      res.status(403).json({ error: 'forbidden', message: '不能创建可见范围大于本人的令牌' });
      return;
    }
    try {
      const created = createApiToken(db, {
        name: String(body['name'] ?? ''),
        role: requestedRole,
        scope: requestedScope,
        memberId: context.memberId,
        expiresAt: typeof body['expires_at'] === 'string' ? body['expires_at'] : null,
        actor: context.user.username,
      });
      recordAudit(db, {
        actor: context.user.username,
        action: 'POST /api/my/tokens',
        target: `token:${created.record.id}`,
        result: 'ok',
      });
      res.status(201).json(created);
    } catch (error) {
      if (error instanceof ApiTokenError) {
        res.status(400).json({ error: error.code, message: error.message });
        return;
      }
      throw error;
    }
  });

  app.delete(ENDPOINTS.api_my_token.replace(/\{([a-z_]+)\}/g, ':$1'), (req, res) => {
    const context = requireLinkedMember(req, res);
    if (!context) return;
    const limit = tokenLimitOf(context.user);
    const id = Number(req.params['token_id']);
    if (!Number.isInteger(id) || id <= 0 || !revokeMemberApiToken(db, id, context.memberId, limit)) {
      res.status(404).json({ error: 'not_found', message: '令牌不存在或无权操作' });
      return;
    }
    recordAudit(db, {
      actor: context.user.username,
      action: 'DELETE /api/my/tokens',
      target: `token:${id}`,
      result: 'ok',
    });
    res.json({ ok: true });
  });

  app.get(ENDPOINTS.terminal_page, (req, res) => {
    const hosts = config.servers.map((server) => ({
      name: server.name,
      host: server.host,
      group: server.group,
    }));
    templating.renderPage(res, 'terminal.html', {
      active_page: 'terminal',
      hosts,
      desktop_mode: isDesktopMode(),
      terminal_allowed: canUseTerminal(db, req),
    });
  });
}
