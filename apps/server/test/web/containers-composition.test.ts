import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/storage/dpapi', () => ({
  dpapiAvailable: () => true,
  protect: (buffer: Buffer) => Buffer.from(buffer),
  unprotect: (buffer: Buffer) => Buffer.from(buffer),
  DpapiUnavailableError: class DpapiUnavailableError extends Error {},
}));

import { containerCatalog } from '../../src/runtime/container-catalog';
import { EventBus } from '../../src/runtime/event-bus';
import type { LiveFrame } from '../../src/runtime/telemetry';
import { createServerApp } from '../../src/web/composition';
import { setAdminPassword } from '../../src/web/routes/auth';
import type { SessionManager } from '../../src/web/session';
import { cleanupStorageTests, freshDb } from '../storage-helpers';

afterEach(() => {
  containerCatalog.remove('gpu-composition');
  cleanupStorageTests();
});

const HOST = 'gpu-composition';
const A = 'd'.repeat(64);

function liveFrame(containerId: string): LiveFrame {
  return {
    sampled_at: Date.now(),
    interval_ms: 1000,
    cpu: 10,
    memory: 20,
    source: 'proc',
    quality: 'ok',
    gpus: [{ uuid: 'u0', index: 0, name: 'A100', util: 30, temperature: 40, used_mb: 100, total_mb: 1000 }],
    jobs: [{ uuid: 'u0', pid: 4321, user: 'li', used_mb: 400, container_id: containerId, container_state: 'docker' }],
    jobs_quality: 'ok',
    jobs_sampled_at: Date.now(),
  };
}

describe('container route composition', () => {
  it('serves the real catalog and the live on_gpu set through the wired app', async () => {
    const fresh = freshDb();
    setAdminPassword(fresh.db, { newPassword: 'correcthorse', username: 'admin' });
    const bus = new EventBus({ heartbeatMs: 0 });
    containerCatalog.update(HOST, {
      instance: 'inst-real',
      sampled_at: Date.now(),
      quality: 'ok',
      containers: [{ id: A, name: 'vision-train' }],
    });
    bus.live.append(HOST, liveFrame(A), Date.now());

    const app = createServerApp({
      db: fresh.db,
      config: { servers: [], appVersion: 'test' } as never,
      eventBus: bus,
      mountStatic: false,
    });
    const cookie = (app.locals.session as SessionManager).createCookie({
      logged_in: true,
      username: 'admin',
      role: 'admin',
      csrf_token: 't',
    });

    const res = await request(app).get(`/api/containers?host=${HOST}`).set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.body.quality).toBe('ok');
    expect(res.body.containers).toHaveLength(1);
    expect(res.body.containers[0]).toMatchObject({
      host: HOST,
      container_ref: A.slice(0, 12),
      name: 'vision-train',
      running: true,
      on_gpu: true,
    });
    expect(JSON.stringify(res.body)).not.toContain(A);
    bus.close();
  });
});
