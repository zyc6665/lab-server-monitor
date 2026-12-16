/**
 * End-to-end ownership flow: member claim → admin approval → live attribution →
 * admin revoke, across the real composed application (`createServerApp`).
 *
 * The test deliberately drives real HTTP (supertest) with real signed session
 * cookies + CSRF headers against a fresh temp SQLite database, the shared
 * `containerCatalog` (the same singleton the probe feeds) and a real `EventBus`
 * whose `live` window the events route reads. No business logic is mocked:
 * ownership resolution, the claim state machine and the telemetry projection all
 * run for real.
 *
 * The single container is observed hosting a *root* GPU process: the only way
 * that job can be attributed to a person is through the audited container
 * binding (a root process is never attributed by account). This is exactly the
 * property the flow pins down.
 */
import path from 'node:path';

import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/storage/dpapi', () => ({
  dpapiAvailable: () => true,
  protect: (buffer: Buffer) => Buffer.from(buffer),
  unprotect: (buffer: Buffer) => Buffer.from(buffer),
  DpapiUnavailableError: class DpapiUnavailableError extends Error {},
}));

import { createWebUser } from '../../src/auth/users';
import { loadConfig } from '../../src/config/config';
import { containerCatalog } from '../../src/runtime/container-catalog';
import { EventBus } from '../../src/runtime/event-bus';
import type { LiveFrame, LiveJob } from '../../src/runtime/telemetry';
import { createMember, linkAccountToMember } from '../../src/storage/members';
import { saveHostUserSnapshot } from '../../src/storage/users';
import { createServerApp } from '../../src/web/composition';
import { setAdminPassword } from '../../src/web/routes/auth';
import type { SessionManager } from '../../src/web/session';
import { cleanupStorageTests, freshDb, type FreshDb } from '../storage-helpers';

const HOST = 'gpu01';
const INSTANCE = 'inst-gpu01';
const GPU_UUID = 'GPU-0000';
const CONTAINER_NAME = 'vision-train';
/** Full 64-hex container id (must stay 64 chars: it is the binding key). */
const CONTAINER_ID = 'a'.repeat(64);
/** A second full id that is never claimed nor bound. */
const UNKNOWN_ID = 'd'.repeat(64);
const ADMIN_PW = 'correcthorse';
const ADMIN_CSRF = 'csrf-admin';

afterEach(() => {
  cleanupStorageTests();
  // The catalog is a process-wide singleton; never let one case leak into another.
  containerCatalog.clear();
});

interface Harness {
  fresh: FreshDb;
  app: ReturnType<typeof createServerApp>;
  bus: EventBus;
  adminCookie: string;
  liCookie: string;
  wangCookie: string;
  liLinkId: number;
}

function snapshotAccounts(): Array<Record<string, unknown>> {
  return [
    { username: 'li', uid: 1001, gid: 1001, in_docker: false, home_exists: true, home_owner: 'li', data_supported: false },
    { username: 'wang', uid: 1002, gid: 1002, in_docker: false, home_exists: true, home_owner: 'wang', data_supported: false },
  ];
}

/** Builds the full app plus two valid, host-snapshotted members (li, wang). */
function setup(): Harness {
  const fresh = freshDb();
  const config = loadConfig({
    SERVERMONITOR_DATA_DIR: path.dirname(fresh.dbPath),
    SERVERMONITOR_APP_VERSION: 'test',
  });
  setAdminPassword(fresh.db, { newPassword: ADMIN_PW, username: 'admin' });

  const bus = new EventBus();
  const app = createServerApp({ db: fresh.db, config, eventBus: bus, mountStatic: false });

  const li = createMember(fresh.db, { displayName: '李同学' });
  const wang = createMember(fresh.db, { displayName: '王同学' });
  const liLinkId = linkAccountToMember(fresh.db, HOST, 'li', li.id, 'admin').id;
  linkAccountToMember(fresh.db, HOST, 'wang', wang.id, 'admin');
  // Fresh host account snapshot so both accounts are live server users.
  saveHostUserSnapshot(fresh.db, HOST, snapshotAccounts() as never);

  const liUser = createWebUser(fresh.db, {
    username: 'li', password: 'oldpassword', role: 'viewer', scope: 'self', memberId: li.id,
  });
  const wangUser = createWebUser(fresh.db, {
    username: 'wang', password: 'oldpassword', role: 'viewer', scope: 'self', memberId: wang.id,
  });

  const sessions = app.locals.session as SessionManager;
  const adminCookie = sessions.createCookie({ logged_in: true, username: 'admin', role: 'admin', csrf_token: ADMIN_CSRF });
  const liCookie = sessions.createCookie({
    logged_in: true, username: 'li', role: 'viewer', user_id: liUser.id,
    member_id: li.id, scope: 'self', session_version: liUser.session_version, csrf_token: 'csrf-li',
  });
  const wangCookie = sessions.createCookie({
    logged_in: true, username: 'wang', role: 'viewer', user_id: wangUser.id,
    member_id: wang.id, scope: 'self', session_version: wangUser.session_version, csrf_token: 'csrf-wang',
  });

  // The live Docker catalog the container routes read (same shared singleton).
  containerCatalog.update(HOST, {
    instance: INSTANCE,
    sampled_at: Date.now(),
    quality: 'ok',
    containers: [{ id: CONTAINER_ID, name: CONTAINER_NAME }],
  });

  return { fresh, app, bus, adminCookie, liCookie, wangCookie, liLinkId };
}

function makeJob(overrides: Partial<LiveJob> & { pid: number; user: string }): LiveJob {
  return { uuid: GPU_UUID, used_mb: 512, ...overrides };
}

/** Appends one fresh frame to the bus with the given jobs, on one GPU. */
function publish(bus: EventBus, jobs: LiveJob[]): void {
  const now = Date.now();
  const frame: LiveFrame = {
    sampled_at: now,
    interval_ms: 1000,
    cpu: 12,
    memory: 20,
    source: 'nvml',
    quality: 'ok',
    gpus: [{ uuid: GPU_UUID, index: 0, name: 'A100', util: 40, temperature: 55, used_mb: 512, total_mb: 81920 }],
    jobs,
    jobs_quality: 'ok',
    jobs_sampled_at: now,
    instance: INSTANCE,
  };
  bus.live.append(HOST, frame, now);
}

/** The last live sample a `GET /api/my/telemetry?host=` returns (may be absent). */
async function myTelemetry(h: Harness, cookie: string) {
  const res = await request(h.app).get(`/api/my/telemetry?host=${HOST}`).set('Cookie', cookie);
  expect(res.status).toBe(200);
  return res;
}

describe('container ownership flow (claim → approve → attribute → revoke)', () => {
  it('attributes a root container job only after approval, and drops it on revoke', async () => {
    const h = setup();
    // A GPU process running as root *inside* the container: attributable only
    // via the binding, never via the root account.
    const rootContainerJob = makeJob({
      pid: 4001, user: 'root', container_id: CONTAINER_ID, container_name: CONTAINER_NAME, container_state: 'docker',
    });
    publish(h.bus, [rootContainerJob]);

    // --- 1. Member claims the container by name -------------------------------
    const created = await request(h.app)
      .post('/api/my/container-claims')
      .set('Cookie', h.liCookie)
      .set('X-CSRF-Token', 'csrf-li')
      .send({ host: HOST, link_id: h.liLinkId, name: CONTAINER_NAME, kind: 'claim' });
    expect(created.status).toBe(201);
    expect(created.body.claim).toMatchObject({ status: 'pending', kind: 'claim' });
    const claimId = created.body.claim.id as number;

    // Pending (unapproved) ownership must not surface the job yet.
    const pendingView = await myTelemetry(h, h.liCookie);
    expect(pendingView.body.samples.at(-1)?.jobs ?? []).toHaveLength(0);

    // --- 2. Admin approves against the live catalog ---------------------------
    const pending = await request(h.app).get('/api/containers/claims?status=pending').set('Cookie', h.adminCookie);
    expect(pending.status).toBe(200);
    expect(pending.body.claims).toHaveLength(1);
    const approved = await request(h.app)
      .post(`/api/containers/claims/${claimId}/approve`)
      .set('Cookie', h.adminCookie)
      .set('X-CSRF-Token', ADMIN_CSRF)
      .send({});
    expect(approved.status).toBe(200);
    expect(approved.body.claim.status).toBe('approved');

    // --- 3. Next observation now attributes the job to the owner --------------
    publish(h.bus, [rootContainerJob]);
    const ownerView = await myTelemetry(h, h.liCookie);
    const ownerPoint = ownerView.body.samples.at(-1);
    expect(ownerPoint?.jobs ?? []).toHaveLength(1);
    expect(ownerPoint.jobs[0]).toMatchObject({ user: 'root', owner: { source: 'container', account: 'li' } });
    // The full container id is never sent to a client; the GPU still counts it.
    expect(ownerView.text).not.toContain(CONTAINER_ID);
    expect(ownerPoint.gpus[0].jobs_total).toBe(1);

    // The other valid member never sees it.
    const otherView = await myTelemetry(h, h.wangCookie);
    expect(otherView.body.samples.at(-1)?.jobs ?? []).toHaveLength(0);
    expect(otherView.text).not.toContain('"account":"li"');

    // --- 4. Operator-only aggregate on /api/telemetry -------------------------
    // A self member cannot read the fleet-wide feed at all.
    expect((await request(h.app).get(`/api/telemetry?host=${HOST}`).set('Cookie', h.liCookie)).status).toBe(403);
    // An admin sees the aggregate card facts and a 12-char ref, never the full id.
    const adminView = await request(h.app).get(`/api/telemetry?host=${HOST}`).set('Cookie', h.adminCookie);
    expect(adminView.status).toBe(200);
    const adminPoint = adminView.body.samples.at(-1);
    expect(adminPoint.jobs).toHaveLength(1);
    expect(adminPoint.jobs[0].container_ref).toBe(CONTAINER_ID.slice(0, 12));
    expect(adminPoint.jobs[0].container_id).toBeUndefined();
    expect(adminPoint.gpus[0].jobs_total).toBe(1);
    expect(adminView.text).not.toContain(CONTAINER_ID);

    // --- 5. Admin revoke removes personal attribution ------------------------
    const mine = await request(h.app).get('/api/my/containers').set('Cookie', h.liCookie);
    expect(mine.status).toBe(200);
    expect(mine.body.containers).toHaveLength(1);
    expect(mine.body.containers[0]).toMatchObject({ container_ref: CONTAINER_ID.slice(0, 12), account: 'li' });
    const bindingId = mine.body.containers[0].id as number;

    const revoked = await request(h.app)
      .post(`/api/containers/bindings/${bindingId}/revoke`)
      .set('Cookie', h.adminCookie)
      .set('X-CSRF-Token', ADMIN_CSRF)
      .send({ reason: '清理' });
    expect(revoked.status).toBe(200);
    expect(revoked.body.binding.ended_at).not.toBeNull();

    publish(h.bus, [rootContainerJob]);
    const afterRevoke = await myTelemetry(h, h.liCookie);
    expect(afterRevoke.body.samples.at(-1)?.jobs ?? []).toHaveLength(0);
    // The physical process is still there; only the *attribution* is gone.
    expect(afterRevoke.body.samples.at(-1)?.gpus?.[0]?.jobs_total ?? 0).toBe(1);
    expect(JSON.stringify(afterRevoke.body)).not.toContain(CONTAINER_ID);
  });

  it('stops personal attribution once the host account snapshot no longer lists the account', async () => {
    const h = setup();
    // Bind directly (admin path) so this case isolates the user-snapshot gate
    // from the claim state machine, then observe a root container job.
    const bound = await request(h.app)
      .post('/api/containers/bindings')
      .set('Cookie', h.adminCookie)
      .set('X-CSRF-Token', ADMIN_CSRF)
      .send({ host: HOST, container_ref: CONTAINER_ID.slice(0, 12), kind: 'exclusive', link_id: h.liLinkId });
    expect(bound.status).toBe(201);

    const rootContainerJob = makeJob({
      pid: 5001, user: 'root', container_id: CONTAINER_ID, container_name: CONTAINER_NAME, container_state: 'docker',
    });
    publish(h.bus, [rootContainerJob]);
    const before = await myTelemetry(h, h.liCookie);
    expect(before.body.samples.at(-1)?.jobs ?? []).toHaveLength(1);

    // The account vanishes from the host scan: even though the binding is still
    // active, personal attribution must disappear (a stale binding never keeps
    // attributing to an account that is gone from the host).
    h.fresh.db.prepare("DELETE FROM host_user_snapshot WHERE host_name = ? AND username = 'li'").run(HOST);
    publish(h.bus, [rootContainerJob]);
    const after = await myTelemetry(h, h.liCookie);
    expect(after.body.samples.at(-1)?.jobs ?? []).toHaveLength(0);
    expect(after.text).not.toContain(CONTAINER_ID);
  });

  it('never maps a container (or unresolved cgroup) job to a member by matching account alone', async () => {
    const h = setup();
    // `li` is a non-root account (uid 1001) present in the host snapshot, so a
    // *native* host process is attributable — but a process inside an unknown
    // container, or with an unreadable cgroup, is not, even for the same user.
    publish(h.bus, [
      makeJob({ pid: 20, user: 'li', container_state: 'host' }),
      makeJob({ pid: 21, user: 'li', container_id: UNKNOWN_ID, container_name: 'other', container_state: 'docker' }),
      makeJob({ pid: 22, user: 'li', container_state: 'unresolved' }),
    ]);

    const view = await myTelemetry(h, h.liCookie);
    const point = view.body.samples.at(-1);
    // Only the genuine native host process is personal; container/unresolved jobs
    // in the same frame stay hidden because they cannot be tied to a binding.
    expect((point?.jobs ?? []).map((job: { pid: number }) => job.pid)).toEqual([20]);
    expect(JSON.stringify(point)).not.toContain(UNKNOWN_ID);
  });
});
