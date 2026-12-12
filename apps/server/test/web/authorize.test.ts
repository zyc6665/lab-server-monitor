import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';

import { canUseTerminal, requiredRole, roleGate, scopeGate } from '../../src/web/middleware/authorize';
import { cleanupStorageTests, freshDb } from '../storage-helpers';

afterEach(() => {
  delete process.env.SERVERMONITOR_DESKTOP;
  cleanupStorageTests();
});

function buildApp(role: string | null, mode = 'admin') {
  const { db } = freshDb();
  const app = express();
  app.locals.session = {
    getSession: () => (role === null ? null : { logged_in: true, username: `u-${role}`, role }),
  };
  app.use(roleGate(db, { mode }));
  for (const path of [
    '/api/settings/monitoring',
    '/api/alerts/1/ack',
    '/api/ssh/sessions',
    '/api/reports/send',
    '/api/settings/hosts/x/collect',
    '/api/unknown',
  ]) {
    app.post(path, (_req, res) => res.json({ ok: true }));
  }
  app.get('/api/overview', (_req, res) => res.json({ ok: true }));
  for (const path of [
    '/api/settings',
    '/api/settings/hosts/collection-status',
    '/api/system/audit',
    '/api/reports/history',
    '/api/system/tasks',
    '/api/users',
  ]) {
    app.get(path, (_req, res) => res.json({ ok: true }));
  }
  for (const path of ['/settings', '/users', '/page']) {
    app.get(path, (_req, res) => res.send('page'));
  }
  return app;
}

describe('role gate', () => {
  it('classifies mutations by least privilege', () => {
    expect(requiredRole('GET', '/api/settings')).toBe('admin');
    expect(requiredRole('GET', '/api/access/users')).toBe('admin');
    expect(requiredRole('GET', '/api/system/audit')).toBe('admin');
    expect(requiredRole('GET', '/api/users/operations')).toBe('admin');
    expect(requiredRole('GET', '/api/reports/history')).toBe('operator');
    expect(requiredRole('GET', '/api/users')).toBe('operator');
    expect(requiredRole('GET', '/api/system/tasks')).toBe('operator');
    expect(requiredRole('GET', '/api/system/tasks/collect/runs')).toBe('operator');
    expect(requiredRole('GET', '/api/settings/hosts/collection-status')).toBeNull();
    expect(requiredRole('GET', '/api/settings/silences')).toBeNull();
    expect(requiredRole('GET', '/api/runtime')).toBeNull();
    expect(requiredRole('GET', '/api/settings/password')).toBeNull();
    expect(requiredRole('POST', '/api/alerts/1/ack')).toBeNull();
    expect(requiredRole('POST', '/api/reports/send')).toBe('operator');
    expect(requiredRole('POST', '/api/settings/hosts/x/collect')).toBe('operator');
    expect(requiredRole('PUT', '/api/settings/monitoring')).toBe('admin');
    expect(requiredRole('POST', '/api/ssh/sessions')).toBe('admin');
    expect(requiredRole('POST', '/api/unknown')).toBe('admin');
  });

  it('lets viewers read but not mutate', async () => {
    const app = buildApp('viewer');
    expect((await request(app).get('/api/overview')).status).toBe(200);
    expect((await request(app).get('/api/settings')).status).toBe(403);
    expect((await request(app).get('/api/system/audit')).status).toBe(403);
    expect((await request(app).get('/api/reports/history')).status).toBe(403);
    expect((await request(app).get('/api/users/operations')).status).toBe(403);
    expect((await request(app).get('/api/settings/hosts/collection-status')).status).toBe(200);
    expect((await request(app).get('/settings')).headers.location).toBe('/');
    expect((await request(app).get('/users')).headers.location).toBe('/');
    expect((await request(app).post('/api/alerts/1/ack')).status).toBe(200);
    const denied = await request(app).post('/api/alerts/1/resolve');
    expect(denied.status).toBe(403);
    expect(denied.body).toEqual({ error: 'forbidden', required: 'operator' });
    expect((await request(app).post('/api/settings/monitoring')).status).toBe(403);
  });

  it('lets operators handle alerts but not configuration', async () => {
    const app = buildApp('operator');
    expect((await request(app).post('/api/alerts/1/ack')).status).toBe(200);
    expect((await request(app).post('/api/settings/hosts/x/collect')).status).toBe(200);
    expect((await request(app).post('/api/settings/monitoring')).status).toBe(403);
    expect((await request(app).post('/api/ssh/sessions')).status).toBe(403);
    expect((await request(app).get('/api/reports/history')).status).toBe(200);
    expect((await request(app).get('/api/system/tasks')).status).toBe(200);
    expect((await request(app).get('/api/users')).status).toBe(200);
    expect((await request(app).get('/settings')).headers.location).toBe('/');
    expect((await request(app).get('/users')).status).toBe(200);
  });

  it('gives admins full access and bypasses the gate in user mode', async () => {
    const admin = buildApp('admin');
    for (const path of ['/api/settings/monitoring', '/api/ssh/sessions', '/api/unknown']) {
      expect((await request(admin).post(path)).status).toBe(200);
    }
    expect((await request(admin).get('/api/settings')).status).toBe(200);
    expect((await request(admin).get('/api/system/audit')).status).toBe(200);
    expect((await request(admin).get('/settings')).status).toBe(200);
    expect((await request(admin).get('/users')).status).toBe(200);
    const member = buildApp('viewer', 'user');
    expect((await request(member).post('/api/settings/monitoring')).status).toBe(200);
  });
});

describe('terminal gate', () => {
  function terminalRequest(role: string | null, address = '10.0.0.5', loggedIn = true) {
    return {
      app: {
        locals: {
          session: {
            getSession: () =>
              role === null
                ? null
                : { logged_in: loggedIn, username: `u-${role}`, role },
          },
        },
      },
      socket: { remoteAddress: address },
      ip: address,
    } as unknown as Parameters<typeof canUseTerminal>[1];
  }

  it('allows remote administrators and rejects viewers/operators', () => {
    const { db } = freshDb();
    expect(canUseTerminal(db, terminalRequest('admin'))).toBe(true);
    expect(canUseTerminal(db, terminalRequest('operator'))).toBe(false);
    expect(canUseTerminal(db, terminalRequest('viewer'))).toBe(false);
  });

  it('rejects anonymous and signed-out requests even when auth is disabled', () => {
    const { db } = freshDb();
    expect(canUseTerminal(db, terminalRequest(null))).toBe(false);
    expect(canUseTerminal(db, terminalRequest('admin', '10.0.0.5', false))).toBe(false);
  });

  it('keeps the local desktop loopback bypass', () => {
    const { db } = freshDb();
    process.env.SERVERMONITOR_DESKTOP = '1';
    expect(canUseTerminal(db, terminalRequest('viewer', '127.0.0.1'))).toBe(true);
    expect(canUseTerminal(db, terminalRequest('viewer', '10.0.0.5'))).toBe(false);
  });
});


describe('scope gate', () => {
  function scopeApp(scope: string) {
    const app = express();
    app.locals.session = { getSession: () => ({ logged_in: true, username: 'u', scope }) };
    app.use(scopeGate());
    app.get('/my', (_req, res) => res.send('my'));
    app.get('/hosts', (_req, res) => res.send('hosts'));
    app.get('/alerts', (_req, res) => res.send('alerts'));
    app.get('/settings', (_req, res) => res.send('settings'));
    app.get('/api/my/summary', (_req, res) => res.json({ ok: true }));
    app.get('/api/my/hosts', (_req, res) => res.json({ hosts: [] }));
    app.get('/static/app.js', (_req, res) => res.type('application/javascript').send('//js'));
    app.get('/api/host/x', (_req, res) => res.json({ ok: true }));
    app.get('/api/alerts', (_req, res) => res.json({ ok: true }));
    app.get('/api/alerts/delivery-failures', (_req, res) => res.json({ failures: [] }));
    app.get('/api/settings/silences', (_req, res) => res.json({ silences: [] }));
    app.get('/api/runtime', (_req, res) => res.json({ url: null }));
    app.get('/api/overview', (_req, res) => res.json({ ok: true }));
    app.get('/api/users', (_req, res) => res.json({ ok: true }));
    app.get('/api/users/history', (_req, res) => res.json({ ok: true }));
    app.get('/api/users/top', (_req, res) => res.json({ ok: true }));
    app.get('/api/users/operations', (_req, res) => res.json({ ok: true }));
    app.get('/api/users/refresh-status', (_req, res) => res.json({ ok: true }));
    app.get('/api/users/execute/status', (_req, res) => res.json({ ok: true }));
    return app;
  }

  it('allows scoped host pages but redirects admin pages and denies fleet APIs', async () => {
    const app = scopeApp('self');
    expect((await request(app).get('/my')).status).toBe(200);
    expect((await request(app).get('/hosts')).status).toBe(200);
    expect((await request(app).get('/alerts')).status).toBe(200);
    expect((await request(app).get('/api/my/summary')).status).toBe(200);
    // Static assets must never be redirected: /my's CSS/JS load through /static.
    expect((await request(app).get('/static/app.js')).status).toBe(200);
    // Scoped host feed for member pages (the fleet overview stays admin-only).
    expect((await request(app).get('/api/my/hosts')).status).toBe(200);
    expect((await request(app).get('/api/host/x')).status).toBe(200);
    expect((await request(app).get('/api/alerts')).status).toBe(200);
    for (const path of ['/api/users', '/api/users/history', '/api/users/top']) {
      const response = await request(app).get(path);
      expect(response.status).toBe(403);
      expect(response.body).toEqual({ error: 'forbidden', scope: 'self' });
    }
    expect((await request(app).get('/api/alerts/delivery-failures')).status).toBe(200);
    expect((await request(app).get('/api/settings/silences')).status).toBe(200);
    expect((await request(app).get('/api/runtime')).status).toBe(200);
    for (const path of [
      '/api/users/operations',
      '/api/users/refresh-status',
      '/api/users/execute/status',
    ]) {
      const response = await request(app).get(path);
      expect(response.status).toBe(403);
      expect(response.body).toEqual({ error: 'forbidden', scope: 'self' });
    }
    const page = await request(app).get('/settings');
    expect(page.status).toBe(302);
    expect(page.headers.location).toBe('/my');
    const denied = await request(app).get('/api/overview');
    expect(denied.status).toBe(403);
    expect(denied.body).toEqual({ error: 'forbidden', scope: 'self' });
  });

  it('leaves all-scoped members untouched', async () => {
    const app = scopeApp('all');
    expect((await request(app).get('/hosts')).status).toBe(200);
    expect((await request(app).get('/api/overview')).status).toBe(200);
    expect((await request(app).get('/api/users/operations')).status).toBe(200);
    expect((await request(app).get('/api/users/refresh-status')).status).toBe(200);
    expect((await request(app).get('/api/users/execute/status')).status).toBe(200);
  });
});
