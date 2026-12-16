/**
 * Baseline security response headers are applied to every response.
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
import { cleanupStorageTests, freshDb } from '../storage-helpers';

afterEach(() => cleanupStorageTests());

function buildApp(): Express {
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
  return createWebApp({ db: fresh.db, config, mountStatic: false });
}

describe('security headers', () => {
  it('adds baseline security headers to /api/version', async () => {
    const res = await request(buildApp()).get('/api/version');
    expect(res.status).toBe(200);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
  });
});
