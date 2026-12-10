import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';

import { requiredRole, roleGate } from '../../src/web/middleware/authorize';
import { cleanupStorageTests, freshDb } from '../storage-helpers';

afterEach(cleanupStorageTests);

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
  app.get('/page', (_req, res) => res.send('page'));
  return app;
}

describe('role gate', () => {
  it('classifies mutations by least privilege', () => {
    expect(requiredRole('GET', '/api/settings')).toBeNull();
    expect(requiredRole('POST', '/api/alerts/1/ack')).toBe('operator');
    expect(requiredRole('POST', '/api/reports/send')).toBe('operator');
    expect(requiredRole('POST', '/api/settings/hosts/x/collect')).toBe('operator');
    expect(requiredRole('PUT', '/api/settings/monitoring')).toBe('admin');
    expect(requiredRole('POST', '/api/ssh/sessions')).toBe('admin');
    expect(requiredRole('POST', '/api/unknown')).toBe('admin');
  });

  it('lets viewers read but not mutate', async () => {
    const app = buildApp('viewer');
    expect((await request(app).get('/api/overview')).status).toBe(200);
    const denied = await request(app).post('/api/alerts/1/ack');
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
  });

  it('gives admins full access and bypasses the gate in user mode', async () => {
    const admin = buildApp('admin');
    for (const path of ['/api/settings/monitoring', '/api/ssh/sessions', '/api/unknown']) {
      expect((await request(admin).post(path)).status).toBe(200);
    }
    const member = buildApp('viewer', 'user');
    expect((await request(member).post('/api/settings/monitoring')).status).toBe(200);
  });
});
