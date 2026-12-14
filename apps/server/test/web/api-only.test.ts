/**
 * Pure-API deployment mode: browser pages disappear, JSON auth stays.
 */
import type { Express } from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/storage/dpapi', () => ({
  dpapiAvailable: () => true,
  protect: (buffer: Buffer) => Buffer.from(buffer),
  unprotect: (buffer: Buffer) => Buffer.from(buffer),
  DpapiUnavailableError: class DpapiUnavailableError extends Error {},
}));

import type { AppConfig } from '../../src/config/config';
import { createWebApp } from '../../src/web/app';
import { registerAuthRoutes } from '../../src/web/routes/auth';
import { cleanupStorageTests, freshDb } from '../storage-helpers';

const ADMIN_PASSWORD = 'api-only-pw';

afterEach(() => cleanupStorageTests());

function makeApp(): Express {
  const fresh = freshDb();
  const config: AppConfig = {
    dbPath: fresh.dbPath,
    host: '127.0.0.1',
    port: 0,
    dataDir: '',
    logDir: '',
    servers: [],
    appVersion: 'test',
  };
  return createWebApp({
    db: fresh.db,
    config,
    apiOnly: true,
    mountStatic: false,
    registerRoutes: (app) => registerAuthRoutes(app, { db: fresh.db, appVersion: 'test' }),
  });
}

describe('api-only web app', () => {
  it('serves only health and API routes; browser pages return JSON 404', async () => {
    const app = makeApp();
    expect((await request(app).get('/healthz')).status).toBe(200);
    expect((await request(app).get('/readyz')).status).toBe(200);
    const version = await request(app).get('/api/version');
    expect(version.status).toBe(200);
    expect(version.body).toMatchObject({ name: 'servermonitor', version: 'test', api_only: true });
    for (const path of ['/', '/login', '/setup', '/my', '/static/style.css']) {
      const res = await request(app).get(path);
      expect(res.status, path).toBe(404);
      expect(res.headers['content-type'], path).toContain('application/json');
      expect(res.text, path).not.toContain('<html');
    }
  });

  it('creates the first admin, logs in with JSON and logs out', async () => {
    const app = makeApp();
    const status = await request(app).get('/api/setup/status');
    expect(status.body).toEqual({ setup_required: true, setup_token_required: false });

    const setup = await request(app)
      .post('/api/setup')
      .send({ username: 'admin', 'password': ADMIN_PASSWORD, confirm: ADMIN_PASSWORD });
    expect(setup.status).toBe(201);
    expect((await request(app).get('/api/setup/status')).body.setup_required).toBe(false);

    const wrong = await request(app)
      .post('/api/auth/login')
      .send({ username: 'admin', 'password': 'wrong-password' });
    expect(wrong.status).toBe(401);
    expect(wrong.body.message).toBe('用户名或密码错误');

    const agent = request.agent(app);
    const login = await agent
      .post('/api/auth/login')
      .send({ username: 'admin', 'password': ADMIN_PASSWORD });
    expect(login.status).toBe(200);
    expect(login.body.ok).toBe(true);
    expect(login.headers['set-cookie']?.[0]).toContain('session=');

    const me = await agent.get('/api/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.logged_in).toBe(true);
    expect(me.body.role).toBe('admin');

    const logout = await agent.post('/api/auth/logout');
    expect(logout.status).toBe(200);
    expect((await agent.get('/api/auth/me')).status).toBe(401);
  });
});
