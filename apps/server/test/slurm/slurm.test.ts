import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/storage/dpapi', () => ({
  dpapiAvailable: () => true,
  protect: (buffer: Buffer) => Buffer.from(buffer),
  unprotect: (buffer: Buffer) => Buffer.from(buffer),
  DpapiUnavailableError: class DpapiUnavailableError extends Error {},
}));

import type { AppConfig, HostConfig } from '../../src/config/config';
import { collectSlurm, parseSinfo, parseSqueue } from '../../src/collect/slurm';
import { createWebApp } from '../../src/web/app';
import { registerSlurmRoutes } from '../../src/web/routes/slurm';
import { setAdminPassword } from '../../src/web/routes/auth';
import type { SessionManager } from '../../src/web/session';
import { cleanupStorageTests, freshDb } from '../storage-helpers';

afterEach(cleanupStorageTests);

const CONFIG: AppConfig = {
  dbPath: '/tmp/slurm.db',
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

describe('Slurm parsing', () => {
  it('parses sinfo and squeue rows', () => {
    expect(parseSinfo('gpu*|up|2|idle|gpu[01-02]')).toEqual([
      { partition: 'gpu', availability: 'up', nodes: 2, state: 'idle', node_list: 'gpu[01-02]' },
    ]);
    expect(parseSqueue('42|alice|gpu|train|RUNNING|01:20:00|gpu01')).toEqual([
      { id: '42', user: 'alice', partition: 'gpu', name: 'train', state: 'RUNNING', time: '01:20:00', node_list: 'gpu01' },
    ]);
  });

  it('reports unavailable when sinfo fails or throws', async () => {
    const failed = await collectSlurm('h', { run: () => ({ stdout: '', stderr: 'not installed', exitStatus: 127 }) });
    expect(failed).toMatchObject({ available: false, message: 'not installed' });
    const thrown = await collectSlurm('h', { run: () => Promise.reject(new Error('ssh down')) });
    expect(thrown).toMatchObject({ available: false, message: 'ssh down' });
  });
});

describe('Slurm routes', () => {
  function build(provider = vi.fn()) {
    const { db } = freshDb();
    setAdminPassword(db, { current: null, newPassword: 'password123', username: 'admin' });
    const app = createWebApp({
      db,
      config: CONFIG,
      mountStatic: false,
      registerRoutes: (instance) => registerSlurmRoutes(instance, {
        appVersion: 'test',
        currentServers: () => [HOST],
        slurm: provider,
      }),
    });
    const cookie = (app.locals.session as SessionManager).createCookie({
      logged_in: true,
      username: 'admin',
      role: 'admin',
      csrf_token: 't',
    });
    return { app, cookie, provider };
  }

  it('serves the page and caches snapshots for 15 seconds', async () => {
    const provider = vi.fn(async () => ({
      host_name: 'gpu-01',
      available: true,
      message: null,
      nodes: [{ partition: 'gpu', availability: 'up', nodes: 2, state: 'idle', node_list: 'gpu[01-02]' }],
      jobs: [],
    }));
    const { app, cookie } = build(provider);
    const page = await request(app).get('/slurm').set('Cookie', cookie);
    expect(page.status).toBe(200);
    expect(page.text).toContain('Slurm 队列');
    const first = await request(app).get('/api/slurm').set('Cookie', cookie);
    expect(first.body).toMatchObject({ available: true, cached: false, host_name: 'gpu-01' });
    const second = await request(app).get('/api/slurm').set('Cookie', cookie);
    expect(second.body.cached).toBe(true);
    expect(provider).toHaveBeenCalledTimes(1);
    expect((await request(app).get('/api/slurm?host=missing').set('Cookie', cookie)).status).toBe(404);
  });

  it('returns 503 when no provider is configured', async () => {
    const { app, cookie } = build(null as never);
    const res = await request(app).get('/api/slurm').set('Cookie', cookie);
    expect(res.status).toBe(503);
  });
});
