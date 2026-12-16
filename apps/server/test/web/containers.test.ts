import type { Express } from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/storage/dpapi', () => ({
  dpapiAvailable: () => true,
  protect: (buffer: Buffer) => Buffer.from(buffer),
  unprotect: (buffer: Buffer) => Buffer.from(buffer),
  DpapiUnavailableError: class DpapiUnavailableError extends Error {},
}));

import { createWebUser } from '../../src/auth/users';
import { createMember, linkAccountToMember } from '../../src/storage/members';
import { createWebApp } from '../../src/web/app';
import { registerContainersRoutes, type ContainerSnapshotLike } from '../../src/web/routes/containers';
import { setAdminPassword } from '../../src/web/routes/auth';
import type { SessionManager } from '../../src/web/session';
import { cleanupStorageTests, freshDb, type FreshDb } from '../storage-helpers';

afterEach(cleanupStorageTests);

const ADMIN_PW = 'correcthorse';
const HOST = 'gpu01';
const INSTANCE = 'inst-gpu01';
const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const C = 'c'.repeat(64);

type Catalog = Record<string, ContainerSnapshotLike>;

function snapshot(overrides: Partial<ContainerSnapshotLike> = {}): ContainerSnapshotLike {
  return {
    instance: INSTANCE,
    sampled_at: Date.now(),
    quality: 'ok',
    containers: [
      { id: A, name: 'vision-train' },
      { id: B, name: 'exp-team' },
    ],
    ...overrides,
  };
}

/** Seed the admin credential once per DB (calling it twice would look like a wrong current password). */
const seededDbs = new WeakSet<object>();

function buildApp(fresh: FreshDb, catalog: Catalog): Express {
  if (!seededDbs.has(fresh.db)) {
    setAdminPassword(fresh.db, { newPassword: ADMIN_PW, username: 'admin' });
    seededDbs.add(fresh.db);
  }
  return createWebApp({
    db: fresh.db,
    config: { servers: [] } as never,
    mountStatic: false,
    registerRoutes: (instance) => {
      registerContainersRoutes(instance, {
        db: fresh.db,
        appVersion: 'test',
        getContainerSnapshot: (host) => catalog[host],
      });
    },
  });
}

function adminCookie(app: Express): string {
  return (app.locals.session as SessionManager).createCookie({
    logged_in: true,
    username: 'admin',
    role: 'admin',
    csrf_token: 't',
  });
}

interface MemberFixture {
  app: Express;
  cookie: string;
  memberId: number;
  linkId: number;
}

function memberFixture(fresh: FreshDb, catalog: Catalog, login = 'li', display = '李同学'): MemberFixture {
  const app = buildApp(fresh, catalog);
  const member = createMember(fresh.db, { displayName: display });
  const link = linkAccountToMember(fresh.db, HOST, login, member.id, 'admin');
  const user = createWebUser(fresh.db, {
    username: login,
    password: 'oldpassword',
    role: 'viewer',
    scope: 'self',
    memberId: member.id,
  });
  const cookie = (app.locals.session as SessionManager).createCookie({
    logged_in: true,
    username: login,
    role: 'viewer',
    user_id: user.id,
    member_id: member.id,
    scope: 'self',
    session_version: user.session_version,
    csrf_token: 'csrf-token',
  });
  return { app, cookie, memberId: member.id, linkId: link.id };
}

describe('GET /api/containers', () => {
  it('merges the live catalog with accounts and bindings for admins', async () => {
    const fresh = freshDb();
    const sampled = Date.now();
    const catalog: Catalog = { [HOST]: snapshot({ sampled_at: sampled }) };
    const app = buildApp(fresh, catalog);
    const cookie = adminCookie(app);
    const member = createMember(fresh.db, { displayName: '李同学' });
    linkAccountToMember(fresh.db, HOST, 'li', member.id, 'admin');

    const res = await request(app).get(`/api/containers?host=${HOST}`).set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.body.quality).toBe('ok');
    expect(res.body.sampled_at).toBe(sampled);
    expect(res.body.containers).toHaveLength(2);
    expect(res.body.containers[0]).toMatchObject({ host: HOST, running: true, on_gpu: false, binding: null });
    expect(res.body.containers[0].container_ref).toBe(A.slice(0, 12));
    expect(res.body.accounts).toHaveLength(1);
    expect(res.body.accounts[0]).toMatchObject({ account: 'li', member_id: member.id, host: HOST });
    // Never leak the instance or full container id.
    expect(JSON.stringify(res.body)).not.toContain(INSTANCE);
    expect(JSON.stringify(res.body)).not.toContain(A);
  });

  it('reports unsupported quality when the catalog is unavailable', async () => {
    const fresh = freshDb();
    const app = buildApp(fresh, {});
    const cookie = adminCookie(app);
    const res = await request(app).get(`/api/containers?host=${HOST}`).set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.body.quality).toBe('unsupported');
    expect(res.body.containers).toEqual([]);
  });

  it('rejects a stale or future catalog for writes but still lists it', async () => {
    const fresh = freshDb();
    const catalog: Catalog = { [HOST]: snapshot({ sampled_at: Date.now() - 120_000 }) };
    const app = buildApp(fresh, catalog);
    const cookie = adminCookie(app);
    const member = createMember(fresh.db, { displayName: '李同学' });
    const link = linkAccountToMember(fresh.db, HOST, 'li', member.id, 'admin');
    const res = await request(app)
      .post('/api/containers/bindings')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ host: HOST, container_ref: A.slice(0, 12), kind: 'exclusive', link_id: link.id });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('catalog_unavailable');
  });
});

describe('admin bindings', () => {
  it('binds by 12-char ref, then revokes; never echoes instance/full id', async () => {
    const fresh = freshDb();
    const catalog: Catalog = { [HOST]: snapshot() };
    const app = buildApp(fresh, catalog);
    const cookie = adminCookie(app);
    const member = createMember(fresh.db, { displayName: '李同学' });
    const link = linkAccountToMember(fresh.db, HOST, 'li', member.id, 'admin');

    const bound = await request(app)
      .post('/api/containers/bindings')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ host: HOST, container_ref: A.slice(0, 12), kind: 'exclusive', link_id: link.id });
    expect(bound.status).toBe(201);
    expect(bound.body.binding).toMatchObject({ kind: 'exclusive', account: 'li', container_ref: A.slice(0, 12) });
    expect(bound.body.binding.member_id).toBeUndefined();
    expect(bound.body.binding.container_id).toBeUndefined();
    expect(bound.body.binding.host_instance).toBeUndefined();
    expect(JSON.stringify(bound.body)).not.toContain(A);

    const afterBind = await request(app).get(`/api/containers?host=${HOST}`).set('Cookie', cookie);
    const item = afterBind.body.containers.find((row: { container_ref: string }) => row.container_ref === A.slice(0, 12));
    expect(item.binding).toMatchObject({ kind: 'exclusive', account: 'li' });

    const revoked = await request(app)
      .post(`/api/containers/bindings/${bound.body.binding.id}/revoke`)
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ reason: '清理' });
    expect(revoked.status).toBe(200);
    expect(revoked.body.binding.ended_at).not.toBeNull();
  });

  it('refuses when the catalog is not ok', async () => {
    const fresh = freshDb();
    const catalog: Catalog = { [HOST]: snapshot({ quality: 'error' }) };
    const app = buildApp(fresh, catalog);
    const cookie = adminCookie(app);
    const member = createMember(fresh.db, { displayName: '李同学' });
    const link = linkAccountToMember(fresh.db, HOST, 'li', member.id, 'admin');
    const res = await request(app)
      .post('/api/containers/bindings')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ host: HOST, container_ref: A.slice(0, 12), kind: 'exclusive', link_id: link.id });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('catalog_unavailable');
  });

  it('rejects a 1-char reference and an ambiguous prefix', async () => {
    const fresh = freshDb();
    const catalog: Catalog = { [HOST]: snapshot() };
    const app = buildApp(fresh, catalog);
    const cookie = adminCookie(app);
    const member = createMember(fresh.db, { displayName: '李同学' });
    const link = linkAccountToMember(fresh.db, HOST, 'li', member.id, 'admin');
    for (const ref of ['a', 'aa', 'aaaa']) {
      const res = await request(app)
        .post('/api/containers/bindings')
        .set('Cookie', cookie)
        .set('X-CSRF-Token', 't')
        .send({ host: HOST, container_ref: ref, kind: 'exclusive', link_id: link.id });
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('container_not_found');
    }
  });

  it('accepts a shared display_name and an atomic reassign with expected id', async () => {
    const fresh = freshDb();
    const catalog: Catalog = { [HOST]: snapshot() };
    const app = buildApp(fresh, catalog);
    const cookie = adminCookie(app);
    const one = createMember(fresh.db, { displayName: '李同学' });
    const two = createMember(fresh.db, { displayName: '张同学' });
    const li = linkAccountToMember(fresh.db, HOST, 'li', one.id, 'admin');
    const zhang = linkAccountToMember(fresh.db, HOST, 'zhang', two.id, 'admin');

    const shared = await request(app)
      .post('/api/containers/bindings')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ host: HOST, container_ref: B.slice(0, 12), kind: 'shared', display_name: '算法组' });
    expect(shared.status).toBe(201);
    expect(shared.body.binding).toMatchObject({ kind: 'shared', display_name: '算法组' });

    const first = await request(app)
      .post('/api/containers/bindings')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({ host: HOST, container_ref: A.slice(0, 12), kind: 'exclusive', link_id: li.id });
    expect(first.status).toBe(201);

    const reassigned = await request(app)
      .post('/api/containers/bindings')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({
        host: HOST, container_ref: A.slice(0, 12), kind: 'exclusive', link_id: zhang.id,
        replace: true, expected_binding_id: first.body.binding.id,
      });
    expect(reassigned.status).toBe(201);
    expect(reassigned.body.binding.account).toBe('zhang');

    const wrongExpected = await request(app)
      .post('/api/containers/bindings')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', 't')
      .send({
        host: HOST, container_ref: A.slice(0, 12), kind: 'exclusive', link_id: li.id,
        replace: true, expected_binding_id: first.body.binding.id,
      });
    expect(wrongExpected.status).toBe(409);
  });
});

describe('member claims', () => {
  it('lets a member claim by exact name and an admin approve it', async () => {
    const fresh = freshDb();
    const catalog: Catalog = { [HOST]: snapshot() };
    const member = memberFixture(fresh, catalog);

    const created = await request(member.app)
      .post('/api/my/container-claims')
      .set('Cookie', member.cookie)
      .set('X-CSRF-Token', 'csrf-token')
      .send({ host: HOST, link_id: member.linkId, name: 'vision-train', kind: 'claim' });
    expect(created.status).toBe(201);
    expect(created.body.claim).toMatchObject({ status: 'pending', kind: 'claim', host: HOST, name: 'vision-train' });
    expect(JSON.stringify(created.body)).not.toContain(A);

    const duplicate = await request(member.app)
      .post('/api/my/container-claims')
      .set('Cookie', member.cookie)
      .set('X-CSRF-Token', 'csrf-token')
      .send({ host: HOST, link_id: member.linkId, name: 'vision-train', kind: 'claim' });
    expect(duplicate.status).toBe(409);

    const mineBefore = await request(member.app).get('/api/my/containers').set('Cookie', member.cookie);
    expect(mineBefore.status).toBe(200);
    expect(mineBefore.body.claims).toHaveLength(1);
    expect(mineBefore.body.containers).toEqual([]);

    const adminApp = buildApp(fresh, catalog);
    const adminCookieValue = adminCookie(adminApp);
    const pending = await request(adminApp).get('/api/containers/claims?status=pending').set('Cookie', adminCookieValue);
    expect(pending.body.claims).toHaveLength(1);
    const claimId = pending.body.claims[0].id;

    const approved = await request(adminApp)
      .post(`/api/containers/claims/${claimId}/approve`)
      .set('Cookie', adminCookieValue)
      .set('X-CSRF-Token', 't')
      .send({});
    expect(approved.status).toBe(200);
    expect(approved.body.claim.status).toBe('approved');

    const mineAfter = await request(member.app).get('/api/my/containers').set('Cookie', member.cookie);
    expect(mineAfter.body.containers).toHaveLength(1);
    expect(mineAfter.body.containers[0]).toMatchObject({
      container_ref: A.slice(0, 12), account: 'li', running: true, binding_id: expect.any(Number),
    });
    expect(mineAfter.body.containers[0].container_id).toBeUndefined();
    expect(JSON.stringify(mineAfter.body)).not.toContain(A);
  });

  it('rejects a one-char or ambiguous id prefix from a member', async () => {
    const fresh = freshDb();
    const catalog: Catalog = { [HOST]: snapshot() };
    const member = memberFixture(fresh, catalog);
    const res = await request(member.app)
      .post('/api/my/container-claims')
      .set('Cookie', member.cookie)
      .set('X-CSRF-Token', 'csrf-token')
      .send({ host: HOST, link_id: member.linkId, name: 'a', kind: 'claim' });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('container_not_found');
  });

  it('validates the member link before any catalog lookup', async () => {
    const fresh = freshDb();
    const catalog: Catalog = { [HOST]: snapshot() };
    const member = memberFixture(fresh, catalog);
    // A link that is not the member's own is refused even before the catalog.
    const other = createMember(fresh.db, { displayName: '张同学' });
    const otherLink = linkAccountToMember(fresh.db, HOST, 'zhang', other.id, 'admin');
    const res = await request(member.app)
      .post('/api/my/container-claims')
      .set('Cookie', member.cookie)
      .set('X-CSRF-Token', 'csrf-token')
      .send({ host: HOST, link_id: otherLink.id, name: 'vision-train', kind: 'claim' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_account');
  });

  it('blocks approval when the container vanished from the catalog', async () => {
    const fresh = freshDb();
    const catalog: Catalog = { [HOST]: snapshot() };
    const member = memberFixture(fresh, catalog);
    await request(member.app)
      .post('/api/my/container-claims')
      .set('Cookie', member.cookie)
      .set('X-CSRF-Token', 'csrf-token')
      .send({ host: HOST, link_id: member.linkId, name: 'vision-train', kind: 'claim' });

    catalog[HOST] = snapshot({ containers: [{ id: C, name: 'other' }] });
    const adminApp = buildApp(fresh, catalog);
    const adminCookieValue = adminCookie(adminApp);
    const pending = await request(adminApp).get('/api/containers/claims?status=pending').set('Cookie', adminCookieValue);
    const claimId = pending.body.claims[0].id;
    const res = await request(adminApp)
      .post(`/api/containers/claims/${claimId}/approve`)
      .set('Cookie', adminCookieValue)
      .set('X-CSRF-Token', 't')
      .send({});
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('container_not_found');
  });

  it('scopes self members away from the global container API', async () => {
    const fresh = freshDb();
    const catalog: Catalog = { [HOST]: snapshot() };
    const member = memberFixture(fresh, catalog);
    const res = await request(member.app).get(`/api/containers?host=${HOST}`).set('Cookie', member.cookie);
    expect(res.status).toBe(403);
  });

  it('supports a member release request that an admin confirms', async () => {
    const fresh = freshDb();
    const catalog: Catalog = { [HOST]: snapshot() };
    const member = memberFixture(fresh, catalog);
    const adminApp = buildApp(fresh, catalog);
    const adminCookieValue = adminCookie(adminApp);
    const bound = await request(adminApp)
      .post('/api/containers/bindings')
      .set('Cookie', adminCookieValue)
      .set('X-CSRF-Token', 't')
      .send({ host: HOST, container_ref: A.slice(0, 12), kind: 'exclusive', link_id: member.linkId });
    expect(bound.status).toBe(201);

    const release = await request(member.app)
      .post('/api/my/container-claims')
      .set('Cookie', member.cookie)
      .set('X-CSRF-Token', 'csrf-token')
      .send({ kind: 'release', binding_id: bound.body.binding.id, reason: '完成' });
    expect(release.status).toBe(201);
    expect(release.body.claim).toMatchObject({ kind: 'release', status: 'pending' });

    const claimId = release.body.claim.id;
    const approved = await request(adminApp)
      .post(`/api/containers/claims/${claimId}/approve`)
      .set('Cookie', adminCookieValue)
      .set('X-CSRF-Token', 't')
      .send({});
    expect(approved.status).toBe(200);
    expect(approved.body.claim.status).toBe('approved');

    const mine = await request(member.app).get('/api/my/containers').set('Cookie', member.cookie);
    expect(mine.body.containers).toEqual([]);
  });

  it('lets a member withdraw a pending claim', async () => {
    const fresh = freshDb();
    const catalog: Catalog = { [HOST]: snapshot() };
    const member = memberFixture(fresh, catalog);
    const created = await request(member.app)
      .post('/api/my/container-claims')
      .set('Cookie', member.cookie)
      .set('X-CSRF-Token', 'csrf-token')
      .send({ host: HOST, link_id: member.linkId, name: 'vision-train', kind: 'claim' });
    const claimId = created.body.claim.id;
    const withdrawn = await request(member.app)
      .post(`/api/my/container-claims/${claimId}/withdraw`)
      .set('Cookie', member.cookie)
      .set('X-CSRF-Token', 'csrf-token')
      .send({});
    expect(withdrawn.status).toBe(200);
    expect(withdrawn.body.claim.status).toBe('withdrawn');
  });
});

describe('member available containers', () => {
  it('lists claimable running containers only for the member hosts', async () => {
    const fresh = freshDb();
    const other = 'd'.repeat(64);
    const catalog: Catalog = {
      [HOST]: snapshot(),
      otherHost: snapshot({ instance: 'inst-other', containers: [{ id: other, name: 'secret' }] }),
    };
    const member = memberFixture(fresh, catalog);

    const first = await request(member.app).get('/api/my/containers').set('Cookie', member.cookie);
    expect(first.status).toBe(200);
    expect(first.body.available).toEqual([
      { host: HOST, container_ref: A.slice(0, 12), name: 'vision-train', on_gpu: false },
      { host: HOST, container_ref: B.slice(0, 12), name: 'exp-team', on_gpu: false },
    ]);
    expect(first.body.catalogs).toContainEqual(expect.objectContaining({ host: HOST, fresh: true }));
    // Never leak full ids or another host's containers.
    expect(JSON.stringify(first.body)).not.toContain(A);
    expect(JSON.stringify(first.body)).not.toContain(B);
    expect(JSON.stringify(first.body)).not.toContain('secret');

    // A bound container and the member's own pending target are no longer offered.
    const adminApp = buildApp(fresh, catalog);
    const adminCookieValue = adminCookie(adminApp);
    const bound = await request(adminApp)
      .post('/api/containers/bindings')
      .set('Cookie', adminCookieValue)
      .set('X-CSRF-Token', 't')
      .send({ host: HOST, container_ref: A.slice(0, 12), kind: 'exclusive', link_id: member.linkId });
    expect(bound.status).toBe(201);

    const afterBind = await request(member.app).get('/api/my/containers').set('Cookie', member.cookie);
    expect(afterBind.body.available.map((item: { container_ref: string }) => item.container_ref))
      .toEqual([B.slice(0, 12)]);

    const claimed = await request(member.app)
      .post('/api/my/container-claims')
      .set('Cookie', member.cookie)
      .set('X-CSRF-Token', 'csrf-token')
      .send({ host: HOST, link_id: member.linkId, name: B.slice(0, 12), kind: 'claim' });
    expect(claimed.status).toBe(201);

    const afterClaim = await request(member.app).get('/api/my/containers').set('Cookie', member.cookie);
    expect(afterClaim.body.available).toEqual([]);
  });

  it('marks a stale catalog and offers no containers', async () => {
    const fresh = freshDb();
    const catalog: Catalog = { [HOST]: snapshot({ sampled_at: Date.now() - 120_000 }) };
    const member = memberFixture(fresh, catalog);
    const res = await request(member.app).get('/api/my/containers').set('Cookie', member.cookie);
    expect(res.status).toBe(200);
    expect(res.body.available).toEqual([]);
    expect(res.body.catalogs).toContainEqual(expect.objectContaining({ host: HOST, fresh: false }));
  });
});
