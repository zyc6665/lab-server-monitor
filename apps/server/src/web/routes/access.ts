/** Web-console account management (`/access`, `/api/access/users`). */
import type { Express } from 'express';

import {
  createWebUser,
  deleteWebUser,
  getWebUser,
  listWebUsers,
  updateWebUser,
  WebUsersError,
} from '../../auth/users';
import { ENDPOINTS } from './registry';
import { createTemplating, type Templating } from '../templating';

type SqliteDatabase = import('better-sqlite3').Database;

export interface AccessRouteDeps {
  db: SqliteDatabase;
  templating?: Templating;
  appVersion?: string;
}

function routePath(template: string): string {
  return template.replace('{user_id}', ':user_id');
}

function errorStatus(code: string): number {
  return code === 'not_found' ? 404 : code === 'last_admin' ? 409 : 400;
}

export function registerAccessRoutes(app: Express, deps: AccessRouteDeps): void {
  const db = deps.db;
  const templating = deps.templating ?? createTemplating({ appVersion: deps.appVersion });

  app.get(ENDPOINTS.access_page, (_req, res) => {
    templating.renderPage(res, 'access.html', { active_page: 'access' });
  });

  app.get(ENDPOINTS.api_access_users, (_req, res) => {
    res.json({ users: listWebUsers(db) });
  });

  app.post(ENDPOINTS.api_access_user_create, (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      const user = createWebUser(db, {
        username: body.username,
        password: body.password,
        role: body.role,
      });
      res.status(201).json({ user });
    } catch (error) {
      if (error instanceof WebUsersError) {
        res.status(errorStatus(error.code)).json({ error: error.code, message: error.message });
        return;
      }
      throw error;
    }
  });

  app.patch(routePath(ENDPOINTS.api_access_user), (req, res) => {
    const id = Number(req.params.user_id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ error: 'invalid_id' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      const user = updateWebUser(db, id, {
        role: body.role,
        disabled: body.disabled,
        password: body.password,
      });
      res.json({ user });
    } catch (error) {
      if (error instanceof WebUsersError) {
        res.status(errorStatus(error.code)).json({ error: error.code, message: error.message });
        return;
      }
      throw error;
    }
  });

  app.delete(routePath(ENDPOINTS.api_access_user), (req, res) => {
    const id = Number(req.params.user_id);
    if (!Number.isInteger(id) || id <= 0) {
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
      if (error instanceof WebUsersError) {
        res.status(errorStatus(error.code)).json({ error: error.code, message: error.message });
        return;
      }
      throw error;
    }
  });
}
