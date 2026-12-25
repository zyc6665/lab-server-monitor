/** Web-console account, member and server-account link management. */
import type { Express } from 'express';

import {
  countAdmins,
  createWebUser,
  deleteWebUser,
  getWebUser,
  listWebUsers,
  updateWebUser,
  WebUsersError,
} from '../../auth/users';
import { loadEffectiveSettings } from '../../config/service';
import {
  addMemberAlias,
  addUsernameAliases,
  countServerAccountLinks,
  createMember,
  deleteMember,
  deleteMemberAlias,
  linkAccountToMember,
  listMemberAliases,
  listMembers,
  listMemberUsernames,
  listServerAccountLinks,
  MembersError,
  parseUsernameList,
  reconcileMemberLinks,
  setAccountLinkManualState,
  syncUsernameAliases,
  updateMember,
} from '../../storage/members';
import {
  accountLifecycleSummary,
  expirePlatformAccounts,
  expireServerAccounts,
  listLifecycleAccounts,
  markAccountDisabled,
  markAccountEnabled,
  type LifecycleStatus,
} from '../../storage/lifecycle';
import {
  approveLinkRequest,
  LinkRequestError,
  listLinkRequests,
  rejectLinkRequest,
} from '../../storage/account-link-requests';
import {
  ApiTokenError,
  createApiToken,
  listApiTokens,
  revokeApiToken,
} from '../../storage/api-tokens';
import { recordAudit } from '../../storage/audit';
import { ENDPOINTS } from './registry';
import { createTemplating, type Templating } from '../templating';
import type { HostConfig } from '../../config/config';

type SqliteDatabase = import('better-sqlite3').Database;

export interface AccessRouteDeps {
  db: SqliteDatabase;
  templating?: Templating;
  appVersion?: string;
  servers?: () => HostConfig[];
}

function routePath(template: string): string {
  return template.replace(/\{([a-z_]+)\}/g, ':$1');
}

function parseId(value: unknown): number | null {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function errorStatus(code: string): number {
  if (code === 'not_found') return 404;
  if (code === 'last_admin') return 409;
  if (code === 'duplicate_alias' || code === 'member_already_bound') {
    return 409;
  }
  return 400;
}

function sendError(res: import('express').Response, error: unknown): boolean {
  if (error instanceof WebUsersError || error instanceof MembersError) {
    res.status(errorStatus(error.code)).json({ error: error.code, message: error.message });
    return true;
  }
  return false;
}

export function registerAccessRoutes(app: Express, deps: AccessRouteDeps): void {
  const db = deps.db;
  const templating = deps.templating ?? createTemplating({ appVersion: deps.appVersion });

  const sessionData = (req: import('express').Request): Record<string, unknown> | null => {
    const manager = req.app.locals['session'] as
      | { getSession?(r: unknown): Record<string, unknown> | null }
      | undefined;
    return manager?.getSession?.(req) ?? null;
  };
  const isCurrentUser = (
    req: import('express').Request,
    user: { id: number; username: string },
  ): boolean => {
    const current = sessionData(req);
    if (!current) return false;
    const uid = Number(current['user_id']);
    if (Number.isInteger(uid) && uid > 0) return uid === user.id;
    return typeof current['username'] === 'string' && current['username'] === user.username;
  };

  app.get(ENDPOINTS.access_page, (_req, res) => {
    templating.renderPage(res, 'access.html', { active_page: 'access' });
  });

  // --- platform accounts --------------------------------------------------
  app.get(ENDPOINTS.api_access_users, (_req, res) => {
    res.json({ users: listWebUsers(db) });
  });

  app.post(ENDPOINTS.api_access_user_create, (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      const result = db.transaction(() => {
        let memberId = body.member_id === undefined || body.member_id === null
          ? null
          : Number(body.member_id);
        const conflicts: string[] = [];
        const serverNames = parseUsernameList(body.server_usernames ?? body.server_username);
        if (memberId === null) {
          const member = createMember(db, {
            displayName: body.display_name ?? body.username,
            email: body.email,
            studentId: body.student_id,
            note: body.note,
            identity: body.identity,
            cohort: body.cohort,
            researchGroup: body.research_group,
          });
          memberId = member.id;
          const username = typeof body.username === 'string' ? body.username.trim() : '';
          // The login name stays a match key; the Chinese display name is not.
          if (username) addUsernameAliases(db, memberId, username);
          if (typeof body.email === 'string' && body.email.trim()) {
            db.prepare(
              `INSERT OR IGNORE INTO member_aliases (member_id, kind, value, normalized, created_at)
               VALUES (?, 'email', ?, ?, datetime('now'))`,
            ).run(memberId, body.email.trim(), body.email.trim().normalize('NFKC').toLowerCase());
          }
        }
        if (serverNames.length > 0) {
          const added = addUsernameAliases(db, memberId, serverNames);
          conflicts.push(...added.conflicts);
        }
        const user = createWebUser(db, {
          username: body.username,
          password: body.password,
          role: body.role,
          memberId,
          scope: body.scope,
          mustChangePassword: true,
          expiresAt: body.expires_at,
        });
        // Match the freshly recorded login names against the scanned hosts so
        // the account links appear without a manual "reconcile" click.
        reconcileMemberLinks(db);
        return { user, usernames: listMemberUsernames(db, memberId), conflicts: Array.from(new Set(conflicts)) };
      })();
      res.status(201).json(result);
    } catch (error) {
      if (!sendError(res, error)) throw error;
    }
  });

  app.post(ENDPOINTS.api_access_users_bulk, (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const ids = Array.isArray(body.member_ids)
      ? body.member_ids.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0)
      : [];
    if (ids.length === 0) {
      res.status(400).json({ error: 'select_members', message: '请选择要开通平台账号的成员。' });
      return;
    }
    const existing = new Set(listWebUsers(db).map((user) => user.member_id).filter((id): id is number => id !== null));
    const created: unknown[] = [];
    const skipped: Array<{ member_id: number; display_name: string; reason: string }> = [];
    for (const member of listMembers(db).filter((item) => ids.includes(item.id))) {
      if (existing.has(member.id)) {
        skipped.push({ member_id: member.id, display_name: member.display_name, reason: '已有平台账号' });
        continue;
      }
      const username = listMemberUsernames(db, member.id)
        .find((name) => /^[a-z_][a-z0-9._-]*$/i.test(name)) ?? listMemberUsernames(db, member.id)[0] ?? '';
      if (!username) {
        skipped.push({ member_id: member.id, display_name: member.display_name, reason: '缺少登录名/用户名别名' });
        continue;
      }
      try {
        const user = createWebUser(db, {
          username,
          password: body.password,
          role: body.role ?? 'viewer',
          memberId: member.id,
          scope: body.scope ?? 'self',
          mustChangePassword: true,
          expiresAt: body.expires_at,
        });
        created.push(user);
        existing.add(member.id);
      } catch (error) {
        if (error instanceof WebUsersError) {
          skipped.push({ member_id: member.id, display_name: member.display_name, reason: error.message });
        } else {
          throw error;
        }
      }
    }
    reconcileMemberLinks(db);
    res.status(201).json({ created, skipped });
  });

  app.patch(routePath(ENDPOINTS.api_access_user), (req, res) => {
    const id = parseId(req.params.user_id);
    if (id === null) {
      res.status(400).json({ error: 'invalid_id' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.disabled === true) {
      const target = getWebUser(db, id);
      if (target && isCurrentUser(req, target) && (target.role !== 'admin' || countAdmins(db) > 1)) {
        res.status(409).json({ error: 'self_action', message: '不能停用当前正在登录的账号' });
        return;
      }
    }
    try {
      const result = db.transaction(() => {
        const user = updateWebUser(db, id, {
          role: body.role,
          disabled: body.disabled,
          password: body.password,
          memberId: body.member_id,
          scope: body.scope,
          mustChangePassword: body.must_change_password,
          expiresAt: body.expires_at,
        });
        const memberId = user.member_id ?? null;
        const conflicts: string[] = [];
        if (memberId !== null) {
          if (body.display_name !== undefined) updateMember(db, memberId, { displayName: body.display_name });
          const names = body.server_usernames ?? body.server_username;
          if (names !== undefined) {
            const synced = syncUsernameAliases(db, memberId, names);
            conflicts.push(...synced.conflicts);
          }
        }
        reconcileMemberLinks(db);
        return {
          user,
          usernames: memberId === null ? [] : listMemberUsernames(db, memberId),
          conflicts: Array.from(new Set(conflicts)),
        };
      })();
      // If an administrator edited their own active account (e.g. linking a
      // member_id), refresh their session cookie so they are not logged out.
      const session = req.app.locals['session'] as
        | {
            getSession?(r: unknown): Record<string, unknown> | null;
            setSession?(r: unknown, d: Record<string, unknown>): void;
          }
        | undefined;
      const current = session?.getSession?.(req) ?? null;
      if (
        current
        && Number(current['user_id']) === result.user.id
        && result.user.disabled === 0
      ) {
        session?.setSession?.(res, {
          ...current,
          role: result.user.role,
          scope: result.user.role === 'viewer' ? 'self' : result.user.scope,
          member_id: result.user.member_id,
          session_version: result.user.session_version,
        });
      }
      res.json(result);
    } catch (error) {
      if (!sendError(res, error)) throw error;
    }
  });

  app.delete(routePath(ENDPOINTS.api_access_user), (req, res) => {
    const id = parseId(req.params.user_id);
    if (id === null) {
      res.status(400).json({ error: 'invalid_id' });
      return;
    }
    const target = getWebUser(db, id);
    if (target === null) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    if (isCurrentUser(req, target) && (target.role !== 'admin' || countAdmins(db) > 1)) {
      res.status(409).json({ error: 'self_action', message: '不能删除当前正在登录的账号' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const deleteMemberToo = body.delete_member === true
      || req.query['delete_member'] === '1'
      || req.query['delete_member'] === 'true';
    try {
      db.transaction(() => {
        deleteWebUser(db, id);
        if (deleteMemberToo && target.member_id !== null) {
          deleteMember(db, target.member_id);
        }
      })();
      reconcileMemberLinks(db);
      res.json({ ok: true, deleted_member: deleteMemberToo && target.member_id !== null });
    } catch (error) {
      if (!sendError(res, error)) throw error;
    }
  });

  // --- laboratory members -------------------------------------------------
  app.get(ENDPOINTS.api_access_members, (req, res) => {
    const identity = String(req.query['identity'] ?? '').trim();
    const allowed = new Set(['student', 'teacher', 'external', 'other']);
    res.json({
      members: listMembers(db, {
        identity: allowed.has(identity) ? identity as 'student' | 'teacher' | 'external' | 'other' : null,
        cohort: String(req.query['cohort'] ?? ''),
        researchGroup: String(req.query['research_group'] ?? ''),
        query: String(req.query['q'] ?? ''),
      }),
    });
  });

  app.get(ENDPOINTS.api_access_options, (_req, res) => {
    const hosts = (deps.servers?.() ?? []).map((server) => ({
      name: server.name,
      group: server.group,
      tags: server.tags,
      allow_user_write: Boolean(server.allow_user_write),
      sudo_ok: Boolean(server.sudo_password),
    }));
    const settings = loadEffectiveSettings(db) as { user_monitoring?: { write_enabled?: unknown } };
    const writeEnabled = settings.user_monitoring?.write_enabled === true;
    res.json({ hosts, members: listMembers(db), write_enabled: writeEnabled });
  });

  app.post(ENDPOINTS.api_access_members, (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      const result = db.transaction(() => {
        const member = createMember(db, {
          displayName: body.display_name,
          email: body.email,
          studentId: body.student_id,
          note: body.note,
          status: body.status,
          researchGroup: body.research_group,
          cohort: body.cohort,
          identity: body.identity,
        });
        const conflicts: string[] = [];
        const serverNames = parseUsernameList(body.server_usernames ?? body.server_username);
        if (serverNames.length > 0) {
          const added = addUsernameAliases(db, member.id, serverNames);
          conflicts.push(...added.conflicts);
        }
        let user: ReturnType<typeof createWebUser> | null = null;
        if (body.create_login && typeof body.create_login === 'object') {
          const login = body.create_login as Record<string, unknown>;
          const loginName = typeof login.username === 'string' ? login.username.trim() : '';
          if (loginName) addUsernameAliases(db, member.id, loginName);
          user = createWebUser(db, {
            username: login.username,
            password: login.password,
            role: login.role ?? 'viewer',
            memberId: member.id,
            scope: login.scope,
            mustChangePassword: true,
            expiresAt: login.expires_at,
          });
        }
        reconcileMemberLinks(db);
        return {
          member,
          ...(user ? { user } : {}),
          usernames: listMemberUsernames(db, member.id),
          conflicts: Array.from(new Set(conflicts)),
        };
      })();
      res.status(201).json(result);
    } catch (error) {
      if (!sendError(res, error)) throw error;
    }
  });

  app.patch(routePath(ENDPOINTS.api_access_member), (req, res) => {
    const id = parseId(req.params.member_id);
    if (id === null) {
      res.status(400).json({ error: 'invalid_id' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.status === 'disabled') {
      const linked = db
        .prepare('SELECT id, username, role FROM web_users WHERE member_id = ?')
        .get(id) as { id: number; username: string; role: string } | undefined;
      if (linked && isCurrentUser(req, linked) && (linked.role !== 'admin' || countAdmins(db) > 1)) {
        res.status(409).json({ error: 'self_action', message: '不能停用与当前登录账号关联的成员' });
        return;
      }
    }
    try {
      const session = sessionData(req) as { username?: string } | null;
      const result = db.transaction(() => {
        const member = updateMember(db, id, {
          actor: session?.username ?? 'admin',
          displayName: body.display_name,
          email: body.email,
          studentId: body.student_id,
          note: body.note,
          status: body.status,
          restoreAccess: body.restore_access === true,
          researchGroup: body.research_group,
          cohort: body.cohort,
          identity: body.identity,
        });
        const conflicts: string[] = [];
        const names = body.server_usernames ?? body.server_username;
        if (names !== undefined) {
          const synced = syncUsernameAliases(db, id, names);
          conflicts.push(...synced.conflicts);
        }
        if (body.status === 'disabled') {
          recordAudit(db, {
            actor: session?.username ?? null,
            action: 'POST /api/access/members/disable',
            target: String(id),
            result: 'ok',
          });
        }
        reconcileMemberLinks(db);
        return {
          member,
          usernames: listMemberUsernames(db, id),
          conflicts: Array.from(new Set(conflicts)),
        };
      })();
      res.json(result);
    } catch (error) {
      if (!sendError(res, error)) throw error;
    }
  });

  app.delete(routePath(ENDPOINTS.api_access_member), (req, res) => {
    const id = parseId(req.params.member_id);
    if (id === null) {
      res.status(400).json({ error: 'invalid_id' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawAction = String(body.web_user_action ?? req.query['web_user_action'] ?? 'unlink');
    const webUserAction: 'unlink' | 'disable' | 'delete' =
      rawAction === 'disable' || rawAction === 'delete' ? rawAction : 'unlink';
    if (webUserAction === 'disable' || webUserAction === 'delete') {
      const linked = db
        .prepare('SELECT id, username, role FROM web_users WHERE member_id = ?')
        .get(id) as { id: number; username: string; role: string } | undefined;
      if (linked && isCurrentUser(req, linked) && (linked.role !== 'admin' || countAdmins(db) > 1)) {
        res.status(409).json({ error: 'self_action', message: '不能停用或删除当前正在登录的账号' });
        return;
      }
    }
    try {
      deleteMember(db, id, { webUserAction });
      reconcileMemberLinks(db);
      res.json({ ok: true });
    } catch (error) {
      if (!sendError(res, error)) throw error;
    }
  });

  app.get(routePath(ENDPOINTS.api_access_member_aliases), (req, res) => {
    const id = parseId(req.params.member_id);
    if (id === null) {
      res.status(400).json({ error: 'invalid_id' });
      return;
    }
    res.json({ aliases: listMemberAliases(db, id) });
  });

  app.post(routePath(ENDPOINTS.api_access_member_aliases), (req, res) => {
    const id = parseId(req.params.member_id);
    if (id === null) {
      res.status(400).json({ error: 'invalid_id' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      const alias = addMemberAlias(db, id, body.kind, body.value);
      reconcileMemberLinks(db);
      res.status(201).json({ alias });
    } catch (error) {
      if (!sendError(res, error)) throw error;
    }
  });

  app.delete(routePath(ENDPOINTS.api_access_member_alias), (req, res) => {
    const memberId = parseId(req.params.member_id);
    const aliasId = parseId(req.params.alias_id);
    if (memberId === null || aliasId === null) {
      res.status(400).json({ error: 'invalid_id' });
      return;
    }
    deleteMemberAlias(db, memberId, aliasId);
    reconcileMemberLinks(db);
    res.json({ ok: true });
  });

  // --- server-account links ----------------------------------------------
  app.get(ENDPOINTS.api_access_links, (req, res) => {
    const requested = String(req.query['status'] ?? 'all');
    const allowed = new Set(['all', 'unmatched', 'auto', 'confirmed', 'conflict', 'ignored', 'attention']);
    const status = allowed.has(requested) ? requested : 'all';
    const host = String(req.query['host'] ?? '').trim();
    const links = listServerAccountLinks(db, {
      status: (status === 'attention' || status === 'all' ? 'all' : status) as
        | 'all' | 'unmatched' | 'auto' | 'confirmed' | 'conflict' | 'ignored',
      host,
    });
    res.json({
      links: status === 'attention'
        ? links.filter((link) => link.status === 'unmatched' || link.status === 'conflict')
        : links,
      counts: countServerAccountLinks(db, { host }),
    });
  });

  app.post(ENDPOINTS.api_access_links, (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const memberId = parseId(body.member_id);
    if (memberId === null) {
      res.status(400).json({ error: 'invalid_id' });
      return;
    }
    try {
      const session = req.app.locals['session']?.getSession?.(req) as
        | { username?: string }
        | null
        | undefined;
      const link = linkAccountToMember(
        db,
        String(body.host_name ?? ''),
        String(body.username ?? ''),
        memberId,
        session?.username ?? null,
      );
      res.json({ link });
    } catch (error) {
      if (!sendError(res, error)) throw error;
    }
  });

  app.post(ENDPOINTS.api_access_link_ignore, (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    setAccountLinkManualState(db, String(body.host_name ?? ''), String(body.username ?? ''), 'ignored');
    res.json({ ok: true });
  });

  app.post(ENDPOINTS.api_access_link_unlink, (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    setAccountLinkManualState(db, String(body.host_name ?? ''), String(body.username ?? ''), 'unmatched');
    res.json({ ok: true });
  });

  app.post(ENDPOINTS.api_access_links_reconcile, (_req, res) => {
    res.json({ result: reconcileMemberLinks(db) });
  });

  // --- member binding requests -------------------------------------------
  const linkRequestActor = (req: import('express').Request): string | null => {
    const session = req.app.locals['session']?.getSession?.(req) as
      | { username?: string }
      | null
      | undefined;
    return session?.username ?? null;
  };

  app.get(ENDPOINTS.api_access_link_requests, (req, res) => {
    const requested = String(req.query['status'] ?? 'pending');
    const allowed = new Set(['pending', 'approved', 'rejected', 'all']);
    res.json({
      requests: listLinkRequests(db, {
        status: (allowed.has(requested) ? requested : 'pending') as
          | 'pending' | 'approved' | 'rejected' | 'all',
        host: String(req.query['host'] ?? ''),
      }),
    });
  });

  app.post(routePath(ENDPOINTS.api_access_link_request_approve), (req, res) => {
    const id = parseId((req.params as Record<string, string>)['request_id']);
    if (id === null) {
      res.status(400).json({ error: 'invalid_id' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const actor = linkRequestActor(req);
    try {
      const result = approveLinkRequest(db, id, actor, body['note']);
      recordAudit(db, {
        actor,
        action: 'POST /api/access/link-requests/:id/approve',
        target: `${result.request.host_name}/${result.request.username}`,
        result: `ok member=${result.request.member_id}`,
      });
      res.json({ ok: true, request: result.request, link: result.link });
    } catch (error) {
      if (error instanceof LinkRequestError) {
        res.status(error.code === 'not_found' ? 404 : error.code === 'already_handled' ? 409 : 400)
          .json({ error: error.code, message: error.message });
        return;
      }
      if (!sendError(res, error)) throw error;
    }
  });

  app.post(routePath(ENDPOINTS.api_access_link_request_reject), (req, res) => {
    const id = parseId((req.params as Record<string, string>)['request_id']);
    if (id === null) {
      res.status(400).json({ error: 'invalid_id' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const actor = linkRequestActor(req);
    try {
      const request = rejectLinkRequest(db, id, actor, body['note']);
      recordAudit(db, {
        actor,
        action: 'POST /api/access/link-requests/:id/reject',
        target: `${request.host_name}/${request.username}`,
        result: 'ok',
      });
      res.json({ ok: true, request });
    } catch (error) {
      if (error instanceof LinkRequestError) {
        res.status(error.code === 'not_found' ? 404 : error.code === 'already_handled' ? 409 : 400)
          .json({ error: error.code, message: error.message });
        return;
      }
      if (!sendError(res, error)) throw error;
    }
  });

  // --- account lifecycle --------------------------------------------------
  const lifecycleStatuses = new Set<LifecycleStatus>([
    'all', 'orphaned', 'expired', 'expiring', 'disabled', 'dormant', 'stale',
  ]);
  app.get(ENDPOINTS.api_access_lifecycle, (req, res) => {
    const requested = String(req.query['status'] ?? 'all');
    const status = lifecycleStatuses.has(requested as LifecycleStatus)
      ? requested as LifecycleStatus
      : 'all';
    const number = (value: unknown, fallback: number, min: number, max: number): number => {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? Math.min(max, Math.max(min, Math.trunc(parsed))) : fallback;
    };
    const staleDays = number(req.query['stale_days'], 90, 1, 3650);
    const dormantDays = number(req.query['dormant_days'], 180, 1, 3650);
    const expiringDays = number(req.query['expiring_days'], 30, 1, 365);
    res.json({
      summary: accountLifecycleSummary(db, { staleDays, dormantDays, expiringDays }),
      accounts: listLifecycleAccounts(db, { status, staleDays, dormantDays, expiringDays }),
    });
  });

  app.post(ENDPOINTS.api_access_lifecycle_expire, (req, res) => {
    const session = req.app.locals['session']?.getSession?.(req) as
      | { username?: string }
      | null
      | undefined;
    const platform = expirePlatformAccounts(db);
    const accounts = expireServerAccounts(db);
    recordAudit(db, {
      actor: session?.username ?? null,
      action: 'POST /api/access/lifecycle/expire',
      target: 'lifecycle',
      result: `ok platform=${platform} accounts=${accounts}`,
    });
    res.json({ ok: true, platform, accounts });
  });

  const linkTarget = (req: import('express').Request): { hostName: string; username: string } | null => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const hostName = String(body.host_name ?? '').trim();
    const username = String(body.username ?? '').trim();
    return hostName && username ? { hostName, username } : null;
  };

  app.post(ENDPOINTS.api_access_link_disable, (req, res) => {
    const target = linkTarget(req);
    if (!target) {
      res.status(400).json({ error: 'invalid_link' });
      return;
    }
    const session = req.app.locals['session']?.getSession?.(req) as
      | { username?: string }
      | null
      | undefined;
    const body = (req.body ?? {}) as Record<string, unknown>;
    markAccountDisabled(db, {
      ...target,
      actor: session?.username ?? null,
      reason: typeof body.reason === 'string' ? body.reason : undefined,
    });
    recordAudit(db, {
      actor: session?.username ?? null,
      action: 'POST /api/access/links/disable',
      target: `${target.hostName}/${target.username}`,
      result: 'ok',
    });
    res.json({ ok: true });
  });

  app.post(ENDPOINTS.api_access_link_enable, (req, res) => {
    const target = linkTarget(req);
    if (!target) {
      res.status(400).json({ error: 'invalid_link' });
      return;
    }
    const session = req.app.locals['session']?.getSession?.(req) as
      | { username?: string }
      | null
      | undefined;
    markAccountEnabled(db, target);
    recordAudit(db, {
      actor: session?.username ?? null,
      action: 'POST /api/access/links/enable',
      target: `${target.hostName}/${target.username}`,
      result: 'ok',
    });
    res.json({ ok: true });
  });

  const tokenActor = (req: import('express').Request): string | null =>
    (req.app.locals['session']?.getSession?.(req) as { username?: string } | null | undefined)
      ?.username ?? null;

  app.get(ENDPOINTS.api_access_tokens, (_req, res) => {
    res.json({ tokens: listApiTokens(db) });
  });

  app.post(ENDPOINTS.api_access_tokens, (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      const created = createApiToken(db, {
        name: String(body.name ?? ''),
        role: body.role as never,
        scope: body.scope as never,
        memberId: parseId(body.member_id),
        expiresAt: typeof body.expires_at === 'string' ? body.expires_at : null,
        actor: tokenActor(req),
      });
      recordAudit(db, {
        actor: tokenActor(req),
        action: 'POST /api/access/tokens',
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

  app.delete(routePath(ENDPOINTS.api_access_token), (req, res) => {
    const id = parseId(req.params['token_id']);
    if (id === null || !revokeApiToken(db, id)) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    recordAudit(db, {
      actor: tokenActor(req),
      action: 'DELETE /api/access/tokens',
      target: `token:${id}`,
      result: 'ok',
    });
    res.json({ ok: true });
  });
}
