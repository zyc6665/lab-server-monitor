import type { Express } from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/storage/dpapi', () => ({
  dpapiAvailable: () => true,
  protect: (buffer: Buffer) => Buffer.from(buffer),
  unprotect: (buffer: Buffer) => Buffer.from(buffer),
  DpapiUnavailableError: class DpapiUnavailableError extends Error {},
}));

import { createWebApp } from '../../src/web/app';
import { registerPagesRoutes } from '../../src/web/routes/pages';
import { setAdminPassword } from '../../src/web/routes/auth';
import { saveSection } from '../../src/config/service';
import type { AppConfig } from '../../src/config/config';
import type { SessionManager } from '../../src/web/session';
import { cleanupStorageTests, freshDb } from '../storage-helpers';

afterEach(() => cleanupStorageTests());

const CSRF = 'csrf-audit-page';

function makeConfig(): AppConfig {
  return {
    dbPath: ':memory:',
    host: '127.0.0.1',
    port: 0,
    dataDir: '',
    logDir: '',
    servers: [],
    appVersion: 'test',
  };
}

function setup(userMode = false): { app: Express; cookie: string } {
  const fresh = freshDb();
  setAdminPassword(fresh.db, { newPassword: 'secret-pass', username: 'admin' });
  if (userMode) {
    saveSection(fresh.db, 'monitoring', { mode: 'user', member_account: 'alice' });
  }
  const config = makeConfig();
  const app = createWebApp({
    db: fresh.db,
    config,
    mountStatic: false,
    registerRoutes: (instance) => {
      registerPagesRoutes(instance, { db: fresh.db, config, appVersion: 'test' });
    },
  });
  const cookie = (app.locals.session as SessionManager).createCookie({
    logged_in: true,
    username: 'admin',
    csrf_token: CSRF,
  });
  return { app, cookie };
}

describe('GET /audit', () => {
  it('renders the audit page with an active sidebar entry', async () => {
    const { app, cookie } = setup();
    const res = await request(app).get('/audit').set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.text).toContain('审计日志');
    expect(res.text).toContain('audit.js');
    expect(res.text).toMatch(/sidebar-link active[^>]*>\s*<span[^>]*>[\s\S]*?审计日志/);
  });

  it('redirects user mode to /my', async () => {
    const { app, cookie } = setup(true);
    const res = await request(app).get('/audit').set('Cookie', cookie);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/my');
  });
});
