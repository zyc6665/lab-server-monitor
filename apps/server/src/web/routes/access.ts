/** Web-console account, member and server-account link management. */
import type { Express } from 'express';

import {
  createWebUser,
  deleteWebUser,
  getWebUser,
  listWebUsers,
  updateWebUser,
  WebUsersError,
} from '../../auth/users';
import {
  addMemberAlias,
  createMember,
  deleteMember,
  deleteMemberAlias,
  linkAccountToMember,
  listMemberAliases,
  listMembers,
  listServerAccountLinks,
  MembersError,
  reconcileMemberLinks,
  setAccountLinkManualState,
  updateMember,
} from '../../storage/members';
import { ENDPOINTS } from './registry';
import { createTemplating, type Templating } from '../templating';

type SqliteDatabase = import('better-sqlite3').Database;

export interface AccessRouteDeps {
  db: SqliteDatabase;
  templating?: Templating;
  appVersion?: string;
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
      const user = db.transaction(() => {
        let memberId = body.member_id === undefined || body.member_id === null
          ? null
          : Number(body.member_id);
        if (memberId === null) {
          const member = createMember(db, {
            displayName: body.display_name ?? body.username,
            email: body.email,
            studentId: body.student_id,
            note: body.note,
          });
          memberId = member.id;
          const username = typeof body.username === 'string' ? body.username.trim() : '';
          if (username) {
            // The login name itself is the strongest automatic match key.
            db.prepare(
              `INSERT OR IGNORE INTO member_aliases (member_id, kind, value, normalized, created_at)
               VALUES (?, 'username', ?, ?, datetime('now'))`,
            ).run(memberId, username, username.normalize('NFKC').toLowerCase());
          }
          if (typeof body.email === 'string' && body.email.trim()) {
            db.prepare(
              `INSERT OR IGNORE INTO member_aliases (member_id, kind, value, normalized, created_at)
               VALUES (?, 'email', ?, ?, datetime('now'))`,
            ).run(memberId, body.email.trim(), body.email.trim().normalize('NFKC').toLowerCase());
          }
        }
        return createWebUser(db, {
          username: body.username,
          password: body.password,
          role: body.role,
          memberId,
          scope: body.scope,
          mustChangePassword: true,
        });
      })();
      res.status(201).json({ user });
    } catch (error) {
      if (!sendError(res, error)) throw error;
    }
  });

  app.patch(routePath(ENDPOINTS.api_access_user), (req, res) => {
    const id = parseId(req.params.user_id);
    if (id === null) {
      res.status(400).json({ error: 'invalid_id' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      const user = updateWebUser(db, id, {
        role: body.role,
        disabled: body.disabled,
        password: body.password,
        memberId: body.member_id,
        scope: body.scope,
        mustChangePassword: body.must_change_password,
      });
      res.json({ user });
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
    if (getWebUser(db, id) === null) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    try {
      deleteWebUser(db, id);
      res.json({ ok: true });
    } catch (error) {
      if (!sendError(res, error)) throw error;
    }
  });

  // --- laboratory members -------------------------------------------------
  app.get(ENDPOINTS.api_access_members, (_req, res) => {
    res.json({ members: listMembers(db) });
  });

  app.post(ENDPOINTS.api_access_members, (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      const member = createMember(db, {
        displayName: body.display_name,
        email: body.email,
        studentId: body.student_id,
        note: body.note,
        status: body.status,
      });
      res.status(201).json({ member });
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
    try {
      const member = updateMember(db, id, {
        displayName: body.display_name,
        email: body.email,
        studentId: body.student_id,
        note: body.note,
        status: body.status,
      });
      res.json({ member });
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
    try {
      deleteMember(db, id);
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
    res.json({ ok: true });
  });

  // --- server-account links ----------------------------------------------
  app.get(ENDPOINTS.api_access_links, (req, res) => {
    const status = String(req.query['status'] ?? 'all');
    const allowed = new Set(['all', 'unmatched', 'auto', 'confirmed', 'conflict', 'ignored']);
    res.json({
      links: listServerAccountLinks(db, {
        status: (allowed.has(status) ? status : 'all') as
          | 'all' | 'unmatched' | 'auto' | 'confirmed' | 'conflict' | 'ignored',
        host: String(req.query['host'] ?? ''),
      }),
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
}
