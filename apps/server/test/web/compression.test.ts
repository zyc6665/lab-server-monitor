import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/storage/dpapi', () => ({
  dpapiAvailable: () => true,
  protect: (buffer: Buffer) => Buffer.from(buffer),
  unprotect: (buffer: Buffer) => Buffer.from(buffer),
  DpapiUnavailableError: class DpapiUnavailableError extends Error {},
}));

import { createWebApp } from '../../src/web/app';
import { setAdminPassword } from '../../src/web/routes/auth';
import type { AppConfig } from '../../src/config/config';
import type { SessionManager } from '../../src/web/session';
import { cleanupStorageTests, freshDb } from '../storage-helpers';

const dirs: string[] = [];
afterEach(() => {
  cleanupStorageTests();
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function config(): AppConfig {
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

function setup(options: { staticDir?: string; disableCompression?: boolean } = {}) {
  const fresh = freshDb();
  setAdminPassword(fresh.db, { newPassword: 'secret-compression', username: 'admin' });
  const app = createWebApp({
    db: fresh.db,
    config: config(),
    staticDir: options.staticDir,
    disableCompression: options.disableCompression,
    registerRoutes: (instance) => {
      instance.get('/api/big', (_req, res) => {
        res.json({ text: 'x'.repeat(4096) });
      });
      instance.get('/api/small', (_req, res) => {
        res.json({ ok: true });
      });
    },
  });
  const cookie = (app.locals.session as SessionManager).createCookie({
    logged_in: true,
    username: 'admin',
    csrf_token: 'csrf-compression',
  });
  return { app, cookie };
}

describe('response compression and static cache headers', () => {
  it('gzips large JSON responses but not small ones', async () => {
    const { app, cookie } = setup();
    const big = await request(app)
      .get('/api/big')
      .set('Cookie', cookie)
      .set('Accept-Encoding', 'gzip');
    expect(big.status).toBe(200);
    expect(big.headers['content-encoding']).toBe('gzip');

    const small = await request(app)
      .get('/api/small')
      .set('Cookie', cookie)
      .set('Accept-Encoding', 'gzip');
    expect(small.status).toBe(200);
    expect(small.headers['content-encoding']).toBeUndefined();
  });

  it('can disable compression for raw-body tests', async () => {
    const { app, cookie } = setup({ disableCompression: true });
    const res = await request(app)
      .get('/api/big')
      .set('Cookie', cookie)
      .set('Accept-Encoding', 'gzip');
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.body.text).toHaveLength(4096);
  });

  it('marks versioned static assets immutable and unversioned ones no-cache', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sm-static-'));
    dirs.push(dir);
    writeFileSync(path.join(dir, 'x.js'), 'console.log(1);\n');
    const { app, cookie } = setup({ staticDir: dir });

    const versioned = await request(app).get('/static/x.js?v=1.0.0').set('Cookie', cookie);
    expect(versioned.status).toBe(200);
    expect(versioned.headers['cache-control']).toContain('immutable');
    expect(versioned.headers['cache-control']).toMatch(/max-age=31536000/);

    const plain = await request(app).get('/static/x.js').set('Cookie', cookie);
    expect(plain.status).toBe(200);
    expect(plain.headers['cache-control']).toBe('no-cache');
  });
});
