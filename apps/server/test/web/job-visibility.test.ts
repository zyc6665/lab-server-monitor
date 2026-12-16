import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';

import { EventBus } from '../../src/runtime/event-bus';
import { parseFrame, type LiveJob } from '../../src/runtime/telemetry';
import { registerEventsRoutes } from '../../src/web/routes/events';
import { containerCatalog } from '../../src/runtime/container-catalog';
import { createBinding, revokeBinding } from '../../src/storage/container-bindings';
import { openDatabase } from '../../src/storage/db';
import { initSchema } from '../../src/storage/schema';

const cidA = 'a'.repeat(64);
const cidB = 'b'.repeat(64);
const openDbs: Array<ReturnType<typeof openDatabase>> = [];

function memoryDb(): ReturnType<typeof openDatabase> {
  const db = openDatabase(':memory:');
  initSchema(db);
  openDbs.push(db);
  return db;
}

afterEach(() => {
  containerCatalog.remove('lab');
  for (const db of openDbs.splice(0)) {
    try { db.close(); } catch { /* closed */ }
  }
});

function gpu() {
  return { uuid: 'abc', name: 'A100', index: 0, util: 50, temperature: 40, used_mb: 10, total_mb: 100 };
}

function sampleOf(jobs: Array<Partial<LiveJob>>) {
  return parseFrame(JSON.stringify({
    sampled_at: 1000, cpu: 10, memory: 20, source: 'proc', instance: 'inst', boot_id: 'secret-boot',
    gpus: [gpu()], jobs,
  }));
}

function build(db: ReturnType<typeof openDatabase>, jobs: Array<Partial<LiveJob>>, session?: unknown) {
  const bus = new EventBus();
  bus.live.append('lab', sampleOf(jobs), Date.now());
  const app = express();
  if (session) app.locals.session = session;
  registerEventsRoutes(app, { bus, db });
  return app;
}

function memberSession(memberId: number) {
  return {
    getSession: () => ({ logged_in: true, scope: 'self', role: 'viewer', member_id: memberId, user_id: 1, session_version: 1 }),
  };
}

function operatorSession() {
  return {
    getSession: () => ({ logged_in: true, scope: 'all', role: 'operator', member_id: null, user_id: 2, session_version: 1 }),
  };
}

function seedMember(db: ReturnType<typeof openDatabase>, name: string, username: string) {
  db.prepare("INSERT INTO members (display_name, status, created_at, updated_at) VALUES (?, 'active', 'x', 'x')").run(name);
  const memberId = Number((db.prepare('SELECT id FROM members WHERE display_name = ?').get(name) as { id: number }).id);
  const info = db.prepare(`INSERT INTO server_account_links
    (host_name, username, member_id, status, source, confidence, manual, created_at, updated_at)
    VALUES ('lab', ?, ?, 'confirmed', 'manual', 1, 1, 'x', 'x')`).run(username, memberId);
  db.prepare("INSERT OR REPLACE INTO host_user_snapshot (host_name, username, uid, gid, collected_at) VALUES ('lab', ?, 1001, 1001, ?)").run(username, new Date().toISOString());
  return { memberId, linkId: Number(info.lastInsertRowid) };
}

describe('telemetry job visibility', () => {
  it('gives admins detail with a container ref but never the full id or machine identity', async () => {
    const db = memoryDb();
    const app = build(db, [
      { uuid: 'abc', user: 'lee', pid: 1, used_mb: 4, process_name: 'python', container_id: cidA, container_name: 'train', container_state: 'docker' },
      { uuid: 'abc', user: 'other', pid: 2, used_mb: 6, process_name: 'bash', container_state: 'host' },
    ]);
    const response = await request(app).get('/api/telemetry?host=lab');
    expect(response.status).toBe(200);
    const point = response.body.samples.at(-1);
    expect(point.jobs).toHaveLength(2);
    const lee = point.jobs.find((job: { user: string }) => job.user === 'lee');
    expect(lee.container_ref).toBe(cidA.slice(0, 12));
    expect(lee.container_name).toBe('train');
    expect(lee.container_id).toBeUndefined();
    expect(point.instance).toBeUndefined();
    expect(point.boot_id).toBeUndefined();
    expect(point.gpus[0].jobs_total).toBe(2);
    expect(JSON.stringify(point)).not.toContain(cidA);
  });

  it('restricts a member feed to their own native jobs without leaking the other account', async () => {
    const db = memoryDb();
    const { memberId } = seedMember(db, '李', 'lee');
    const app = build(db, [
      { uuid: 'abc', user: 'lee', pid: 1, used_mb: 4, container_state: 'host' },
      { uuid: 'abc', user: 'other', pid: 2, used_mb: 6, container_state: 'host' },
    ], memberSession(memberId));
    const response = await request(app).get('/api/my/telemetry?host=lab');
    const point = response.body.samples.at(-1);
    expect(point.jobs).toHaveLength(1);
    expect(point.jobs[0].user).toBe('lee');
    expect(point.jobs[0].container_ref).toBeUndefined();
    expect(point.gpus[0].jobs_total).toBe(2);
    expect(JSON.stringify(point)).not.toContain('other');
  });

  it('attributes container jobs only via the member binding, even with a colliding process account', async () => {
    const db = memoryDb();
    const me = seedMember(db, '李', 'li');
    const other = seedMember(db, '张', 'zhang');
    containerCatalog.update('lab', {
      instance: 'inst', sampled_at: Date.now(), quality: 'ok',
      containers: [{ id: cidA, name: 'train' }, { id: cidB, name: 'other' }],
    });
    const bindingA = createBinding(db, { hostName: 'lab', hostInstance: 'inst', containerId: cidA, kind: 'exclusive', linkId: me.linkId });
    createBinding(db, { hostName: 'lab', hostInstance: 'inst', containerId: cidB, kind: 'exclusive', linkId: other.linkId });
    const app = build(db, [
      { uuid: 'abc', user: 'root', pid: 1, used_mb: 4, container_id: cidA, container_name: 'train', container_state: 'docker' },
      // Runs under my account but inside the *other* member's container: must not leak.
      { uuid: 'abc', user: 'li', pid: 2, used_mb: 4, container_id: cidB, container_name: 'other', container_state: 'docker' },
      { uuid: 'abc', user: 'li', pid: 3, used_mb: 2, container_state: 'host' },
    ], memberSession(me.memberId));

    const first = await request(app).get('/api/my/telemetry?host=lab');
    expect(first.body.samples.at(-1).jobs.map((job: { pid: number }) => job.pid).sort()).toEqual([1, 3]);
    expect(JSON.stringify(first.body)).not.toContain(cidA);

    // Revoking the binding drops the stale owned job on the next read.
    revokeBinding(db, bindingA.id, 'admin', 'test');
    const second = await request(app).get('/api/my/telemetry?host=lab');
    expect(second.body.samples.at(-1).jobs.map((job: { pid: number }) => job.pid)).toEqual([3]);
  });

  it('treats an operator as an observer on fleet telemetry', async () => {
    const db = memoryDb();
    const app = build(db, [
      { uuid: 'abc', user: 'lee', pid: 1, used_mb: 4, container_id: cidA, container_name: 'train', container_state: 'docker' },
    ], operatorSession());
    const response = await request(app).get('/api/telemetry?host=lab');
    const point = response.body.samples.at(-1);
    expect(point.jobs).toBeUndefined();
    expect(point.gpus[0].jobs_total).toBe(1);
    expect(JSON.stringify(point)).not.toContain('lee');
    expect(JSON.stringify(point)).not.toContain(cidA);
  });

  it('returns no samples for a self-scoped account with no linked server accounts', async () => {
    const db = memoryDb();
    const app = build(db, [
      { uuid: 'abc', user: 'other', pid: 2, used_mb: 6, container_state: 'host' },
    ], { getSession: () => ({ logged_in: true, scope: 'self', role: 'viewer', member_id: 0, user_id: 3, session_version: 1 }) });
    const response = await request(app).get('/api/my/telemetry');
    expect(response.body.samples).toEqual([]);
    expect(JSON.stringify(response.body)).not.toContain('other');
  });

  it('never attributes a docker or unreadable job to a member by account alone', async () => {
    const db = memoryDb();
    const me = seedMember(db, '李', 'li');
    const app = build(db, [
      { uuid: 'abc', user: 'li', pid: 1, used_mb: 1, container_state: 'host' },
      // Docker reported without a resolvable full id: cannot be tied to a binding.
      { uuid: 'abc', user: 'li', pid: 2, used_mb: 1, container_state: 'docker' },
      // Full id present but no binding/catalog entry -> unclaimed, not native.
      { uuid: 'abc', user: 'li', pid: 3, used_mb: 1, container_id: cidA, container_state: 'docker' },
      // Unreadable cgroup must never be treated as native either.
      { uuid: 'abc', user: 'li', pid: 4, used_mb: 1, container_state: 'unresolved' },
    ], memberSession(me.memberId));
    const response = await request(app).get('/api/my/telemetry?host=lab');
    expect(response.body.samples.at(-1).jobs.map((job: { pid: number }) => job.pid)).toEqual([1]);
  });

  it('refuses to attribute a sample from a different machine instance than the catalog', async () => {
    const db = memoryDb();
    const me = seedMember(db, '李', 'li');
    // Catalog names the *current* instance; the sample frame carries 'inst'.
    containerCatalog.update('lab', {
      instance: 'new-inst', sampled_at: Date.now(), quality: 'ok',
      containers: [{ id: cidA, name: 'train' }],
    });
    createBinding(db, { hostName: 'lab', hostInstance: 'new-inst', containerId: cidA, kind: 'exclusive', linkId: me.linkId });
    const app = build(db, [
      { uuid: 'abc', user: 'root', pid: 1, used_mb: 1, container_id: cidA, container_name: 'train', container_state: 'docker' },
    ], memberSession(me.memberId));
    const response = await request(app).get('/api/my/telemetry?host=lab');
    // The stale-instance sample must not borrow the current instance's binding.
    expect(response.body.samples.at(-1)?.jobs ?? []).toHaveLength(0);
    expect(JSON.stringify(response.body)).not.toContain(cidA);
  });
});
