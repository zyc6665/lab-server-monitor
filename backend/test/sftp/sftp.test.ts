import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/storage/dpapi', () => ({
  dpapiAvailable: () => true,
  protect: (buffer: Buffer) => Buffer.from(buffer),
  unprotect: (buffer: Buffer) => Buffer.from(buffer),
  DpapiUnavailableError: class DpapiUnavailableError extends Error {},
}));

import type { AppConfig, HostConfig } from '../../src/config/config';
import { createWebApp } from '../../src/web/app';
import { registerSftpRoutes, resolveRemotePath, SftpPathError } from '../../src/web/routes/sftp';
import { setAdminPassword } from '../../src/web/routes/auth';
import type { SessionManager } from '../../src/web/session';
import { cleanupStorageTests, freshDb } from '../storage-helpers';

afterEach(cleanupStorageTests);

const CONFIG: AppConfig = {
  dbPath: '/tmp/sftp.db',
  host: '127.0.0.1',
  port: 8080,
  dataDir: '',
  logDir: '',
  servers: [],
  appVersion: 'test',
};

const HOST = {
  name: 'gpu-01',
  host: '10.0.0.1',
  user: 'root',
  auth_type: 'key',
  key_path: '/tmp/key',
  port: 22,
} as HostConfig;

function fakeSession(overrides: Record<string, unknown> = {}) {
  return {
    list: vi.fn(async () => [
      { name: 'logs', size: 0, mtime: '2026-12-10T00:00:00.000Z', directory: true },
      { name: 'a.txt', size: 5, mtime: '2026-12-10T00:00:00.000Z', directory: false },
    ]),
    stat: vi.fn(async () => ({ size: 5, directory: false })),
    readFile: vi.fn(async () => Buffer.from('hello')),
    writeFile: vi.fn(async () => undefined),
    mkdir: vi.fn(async () => undefined),
    unlink: vi.fn(async () => undefined),
    close: vi.fn(),
    ...overrides,
  };
}

function build(options: { enabled?: boolean; maxBytes?: number; session?: ReturnType<typeof fakeSession>; allowed?: boolean } = {}) {
  const { db } = freshDb();
  setAdminPassword(db, { current: null, newPassword: 'password123', username: 'admin' });
  const session = options.session ?? fakeSession();
  const openSession = vi.fn(async () => session);
  const app = createWebApp({
    db,
    config: CONFIG,
    mountStatic: false,
    registerRoutes: (instance) => registerSftpRoutes(instance, {
      currentServers: () => [HOST],
      settings: () => ({
        enabled: options.enabled !== false,
        root: '/data',
        maxBytes: options.maxBytes ?? 1024,
      }),
      openSession,
      isAllowed: () => options.allowed !== false,
    }),
  });
  const cookie = (app.locals.session as SessionManager).createCookie({
    logged_in: true,
    username: 'admin',
    role: 'admin',
    csrf_token: 't',
  });
  return { app, cookie, session, openSession };
}

describe('resolveRemotePath', () => {
  it('keeps paths inside the configured root', () => {
    expect(resolveRemotePath('/data', '.')).toBe('/data');
    expect(resolveRemotePath('/data', 'logs/a.txt')).toBe('/data/logs/a.txt');
    expect(resolveRemotePath('/data', '/data/x')).toBe('/data/x');
    expect(() => resolveRemotePath('/data', '../etc/passwd')).toThrow(SftpPathError);
    expect(() => resolveRemotePath('/data', '/etc/passwd')).toThrow(SftpPathError);
    expect(() => resolveRemotePath('/data', 'a\0b')).toThrow(SftpPathError);
  });
});

describe('SFTP routes', () => {
  it('lists, downloads and uploads inside the root', async () => {
    const { app, cookie, session } = build();
    const list = await request(app).get('/api/sftp/list?host=gpu-01&path=.').set('Cookie', cookie);
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({ path: '/data', root: '/data' });
    expect(list.body.entries).toHaveLength(2);
    session.close.mockClear();

    const download = await request(app)
      .get('/api/sftp/download?host=gpu-01&path=a.txt')
      .set('Cookie', cookie);
    expect(download.status).toBe(200);
    expect(download.body.toString()).toBe('hello');

    const upload = await request(app)
      .post('/api/sftp/upload?host=gpu-01&path=b.txt')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('world'));
    expect(upload.status).toBe(200);
    expect(session.writeFile).toHaveBeenCalledWith('/data/b.txt', Buffer.from('world'));
  });

  it('rejects traversal, oversize files, unknown hosts and disabled feature', async () => {
    const { app, cookie } = build();
    expect((await request(app).get('/api/sftp/list?host=gpu-01&path=../../etc').set('Cookie', cookie)).status).toBe(400);
    expect((await request(app).get('/api/sftp/list?host=nope&path=.').set('Cookie', cookie)).status).toBe(404);
    const big = await request(app)
      .post('/api/sftp/upload?host=gpu-01&path=big.bin')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.alloc(2048));
    expect(big.status).toBe(413);

    const disabled = build({ enabled: false });
    const denied = await request(disabled.app).get('/api/sftp/list?host=gpu-01').set('Cookie', disabled.cookie);
    expect(denied.status).toBe(403);
    expect(denied.body.error).toBe('sftp_disabled');

    const remote = build({ allowed: false });
    expect((await request(remote.app).get('/api/sftp/list?host=gpu-01').set('Cookie', remote.cookie)).status).toBe(403);
  });
});
