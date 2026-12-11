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
import { SCHEMA_VERSION } from '../../src/storage/schema';
import { cleanupStorageTests, freshDb, type FreshDb } from '../storage-helpers';

afterEach(() => {
  cleanupStorageTests();
});

function makeConfig(): AppConfig {
  return {
    dbPath: '',
    host: '127.0.0.1',
    port: 0,
    dataDir: '',
    logDir: '',
    servers: [],
    appVersion: 'test',
  };
}

function makeApp(fresh: FreshDb) {
  return createWebApp({ db: fresh.db, config: makeConfig(), mountStatic: false });
}

describe('GET /readyz', () => {
  it('reports ready for a migrated database with a writable data directory', async () => {
    const fresh = freshDb();
    const res = await request(makeApp(fresh)).get('/readyz').expect(200);
    expect(res.body).toEqual({
      status: 'ready',
      checks: { db: 'ok', schema: 'ok', tables: 'ok', dataDir: 'ok' },
    });
  });

  it('reports not ready when the schema version does not match', async () => {
    const fresh = freshDb();
    fresh.db.pragma(`user_version = ${SCHEMA_VERSION - 1}`);
    const res = await request(makeApp(fresh)).get('/readyz').expect(503);
    expect(res.body.status).toBe('not_ready');
    expect(res.body.checks.schema).toContain('expected');
  });

  it('reports not ready after the database is closed', async () => {
    const fresh = freshDb();
    const app = makeApp(fresh);
    fresh.db.close();
    const res = await request(app).get('/readyz').expect(503);
    expect(res.body.checks.db).toBe('error');
  });
});
