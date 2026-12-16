import { afterEach, describe, expect, it } from 'vitest';

import { linkAccountToMember, createMember } from '../../src/storage/members';
import {
  approveClaim,
  ContainerError,
  createBinding,
  createContainerClaim,
  createReleaseClaim,
  listClaims,
  listHostAccounts,
  listMemberContainers,
  rejectClaim,
  resolveContainerOwner,
  revokeBinding,
  withdrawClaim,
} from '../../src/storage/container-bindings';
import { migrateLegacy } from '../../src/storage/migrate';
import { cleanupStorageTests, freshDb } from '../storage-helpers';

afterEach(cleanupStorageTests);

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);
const HOST = 'gpu01';
const INSTANCE = 'inst-gpu01';

function seedMember(fresh: ReturnType<typeof freshDb>, display: string, login: string, host = HOST) {
  const member = createMember(fresh.db, { displayName: display });
  const link = linkAccountToMember(fresh.db, host, login, member.id, 'admin');
  return { member, link };
}

describe('container-bindings storage', () => {
  it('migrates a v19 database to v20 and re-runs idempotently', () => {
    const fresh = freshDb();
    fresh.db.exec(`
      DROP TABLE IF EXISTS container_bindings;
      DROP TABLE IF EXISTS container_claims;
      DROP TABLE IF EXISTS job_owner_segments;
    `);
    fresh.db.pragma('user_version = 19');
    const first = migrateLegacy(fresh.db);
    expect(first.userVersion).toBe(21);
    expect(fresh.db.pragma('user_version', { simple: true })).toBe(21);
    const tables = fresh.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all() as Array<{ name: string }>;
    const names = tables.map((row) => row.name);
    expect(names).toContain('container_bindings');
    expect(names).toContain('container_claims');
    expect(names).toContain('job_owner_segments');
    expect(() => migrateLegacy(fresh.db)).not.toThrow();
    expect(fresh.db.pragma('user_version', { simple: true })).toBe(21);
  });

  it('resolves unclaimed → container → shared → conflict', () => {
    const fresh = freshDb();
    const { member, link } = seedMember(fresh, '李同学', 'li');

    expect(resolveContainerOwner(fresh.db, HOST, INSTANCE, A)).toEqual({ source: 'unclaimed' });

    createBinding(fresh.db, {
      hostName: HOST, hostInstance: INSTANCE, containerId: A, containerName: 'vision-train',
      kind: 'exclusive', linkId: link.id, createdBy: 'admin',
    });
    expect(resolveContainerOwner(fresh.db, HOST, INSTANCE, A)).toMatchObject({
      source: 'container', member_id: member.id, link_id: link.id, account: 'li',
    });

    // A different container resolves as shared when bound as a shared contact.
    createBinding(fresh.db, {
      hostName: HOST, hostInstance: INSTANCE, containerId: B, containerName: 'team-exp',
      kind: 'shared', displayName: '算法组', createdBy: 'admin',
    });
    expect(resolveContainerOwner(fresh.db, HOST, INSTANCE, B)).toMatchObject({
      source: 'shared', display_name: '算法组',
    });

    // Deleting the member drops the personal attribution to `conflict`.
    fresh.db.prepare('UPDATE members SET status = ? WHERE id = ?').run('disabled', member.id);
    expect(resolveContainerOwner(fresh.db, HOST, INSTANCE, A).source).toBe('conflict');
  });

  it('treats an unknown/empty instance or bad id as unknown', () => {
    const fresh = freshDb();
    expect(resolveContainerOwner(fresh.db, HOST, '', A)).toEqual({ source: 'unknown' });
    expect(resolveContainerOwner(fresh.db, HOST, INSTANCE, 'not-a-real-id')).toEqual({ source: 'unknown' });
  });

  it('refuses duplicate active bindings and supports explicit transfer', () => {
    const fresh = freshDb();
    const one = seedMember(fresh, '李同学', 'li');
    const two = seedMember(fresh, '张同学', 'zhang');

    const first = createBinding(fresh.db, {
      hostName: HOST, hostInstance: INSTANCE, containerId: A, kind: 'exclusive', linkId: one.link.id,
    });
    expect(() => createBinding(fresh.db, {
      hostName: HOST, hostInstance: INSTANCE, containerId: A, kind: 'exclusive', linkId: two.link.id,
    })).toThrow(ContainerError);

    const transferred = createBinding(fresh.db, {
      hostName: HOST, hostInstance: INSTANCE, containerId: A, kind: 'exclusive', linkId: two.link.id,
      replace: true, expectedBindingId: first.id,
    });
    const old = fresh.db.prepare('SELECT ended_at FROM container_bindings WHERE id = ?').get(first.id) as
      | { ended_at: string | null }
      | undefined;
    expect(old?.ended_at).not.toBeNull();
    expect(resolveContainerOwner(fresh.db, HOST, INSTANCE, A)).toMatchObject({
      source: 'container', member_id: two.member.id,
    });
    expect(transferred.kind).toBe('exclusive');
  });

  it('requires the expected binding id to atomically reassign', () => {
    const fresh = freshDb();
    const one = seedMember(fresh, '李同学', 'li');
    const two = seedMember(fresh, '张同学', 'zhang');
    const first = createBinding(fresh.db, {
      hostName: HOST, hostInstance: INSTANCE, containerId: A, kind: 'exclusive', linkId: one.link.id,
    });
    // replace without a matching expected id is refused
    expect(() => createBinding(fresh.db, {
      hostName: HOST, hostInstance: INSTANCE, containerId: A, kind: 'exclusive', linkId: two.link.id,
      replace: true,
    })).toThrow(/标识/);
    expect(() => createBinding(fresh.db, {
      hostName: HOST, hostInstance: INSTANCE, containerId: A, kind: 'exclusive', linkId: two.link.id,
      replace: true, expectedBindingId: first.id + 999,
    })).toThrow(/已被更改/);
  });

  it('rejects a binding to an expired or wrong-host account', () => {
    const fresh = freshDb();
    const { member, link } = seedMember(fresh, '李同学', 'li');
    fresh.db.prepare('UPDATE server_account_links SET expires_at = ? WHERE id = ?')
      .run('2000-01-01T00:00:00Z', link.id);
    expect(() => createBinding(fresh.db, {
      hostName: HOST, hostInstance: INSTANCE, containerId: A, kind: 'exclusive', linkId: link.id,
    })).toThrow(/激活|过期/);
    expect(resolveContainerOwner(fresh.db, HOST, INSTANCE, A).source).toBe('unclaimed');
    // A link that was used before it expired becomes `conflict`.
    fresh.db.prepare('UPDATE server_account_links SET expires_at = NULL WHERE id = ?').run(link.id);
    createBinding(fresh.db, {
      hostName: HOST, hostInstance: INSTANCE, containerId: A, kind: 'exclusive', linkId: link.id,
    });
    expect(resolveContainerOwner(fresh.db, HOST, INSTANCE, A).source).toBe('container');
    fresh.db.prepare('UPDATE server_account_links SET expires_at = ? WHERE id = ?')
      .run('2000-01-01T00:00:00Z', link.id);
    expect(resolveContainerOwner(fresh.db, HOST, INSTANCE, A).source).toBe('conflict');
    expect(member.id).toBeGreaterThan(0);
  });

  it('lists host accounts and member containers', () => {
    const fresh = freshDb();
    const one = seedMember(fresh, '李同学', 'li');
    createBinding(fresh.db, {
      hostName: HOST, hostInstance: INSTANCE, containerId: A, containerName: 'vision-train',
      kind: 'exclusive', linkId: one.link.id,
    });
    const accounts = listHostAccounts(fresh.db, HOST);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({ member_id: one.member.id, account: 'li', host: HOST });

    const mine = listMemberContainers(fresh.db, one.member.id);
    expect(mine.containers).toHaveLength(1);
    expect(mine.containers[0].container_ref).toBe(A.slice(0, 12));
    expect(mine.accounts.map((a) => a.account)).toContain('li');
  });

  it('handles the claim → approval flow and invalidates competitors', () => {
    const fresh = freshDb();
    const one = seedMember(fresh, '李同学', 'li');
    const two = seedMember(fresh, '张同学', 'zhang');

    const c1 = createContainerClaim(fresh.db, {
      memberId: one.member.id, hostName: HOST, hostInstance: INSTANCE, containerId: A,
      containerName: 'vision-train', linkId: one.link.id,
    });
    expect(c1.status).toBe('pending');
    expect(() => createContainerClaim(fresh.db, {
      memberId: one.member.id, hostName: HOST, hostInstance: INSTANCE, containerId: A,
      linkId: one.link.id,
    })).toThrow(/待处理申请/);

    const c2 = createContainerClaim(fresh.db, {
      memberId: two.member.id, hostName: HOST, hostInstance: INSTANCE, containerId: A,
      containerName: 'vision-train', linkId: two.link.id,
    });

    const approved = approveClaim(fresh.db, c1.id, 'admin', { currentName: 'vision-train' });
    expect(approved.status).toBe('approved');
    expect(resolveContainerOwner(fresh.db, HOST, INSTANCE, A)).toMatchObject({
      source: 'container', member_id: one.member.id,
    });

    const competitors = listClaims(fresh.db, { status: 'all' }).filter((claim) => claim.id === c2.id);
    expect(competitors[0].status).toBe('rejected');

    // Idempotent re-approval.
    expect(approveClaim(fresh.db, c1.id, 'admin', {}).status).toBe('approved');
  });

  it('returns 409-style conflict when someone else already bound the container', () => {
    const fresh = freshDb();
    const one = seedMember(fresh, '李同学', 'li');
    const two = seedMember(fresh, '张同学', 'zhang');
    createBinding(fresh.db, {
      hostName: HOST, hostInstance: INSTANCE, containerId: A, kind: 'exclusive', linkId: one.link.id,
    });
    const claim = createContainerClaim(fresh.db, {
      memberId: two.member.id, hostName: HOST, hostInstance: INSTANCE, containerId: A, linkId: two.link.id,
    });
    try {
      approveClaim(fresh.db, claim.id, 'admin', {});
      throw new Error('expected conflict');
    } catch (error) {
      expect(error).toBeInstanceOf(ContainerError);
      expect((error as ContainerError).code).toBe('conflict');
    }
  });

  it('re-validates the member/link at approval time', () => {
    const fresh = freshDb();
    const one = seedMember(fresh, '李同学', 'li');
    const claim = createContainerClaim(fresh.db, {
      memberId: one.member.id, hostName: HOST, hostInstance: INSTANCE, containerId: A, linkId: one.link.id,
    });
    fresh.db.prepare('UPDATE members SET status = ? WHERE id = ?').run('disabled', one.member.id);
    expect(() => approveClaim(fresh.db, claim.id, 'admin', {})).toThrow(/成员/);
  });

  it('supports release claims ending the binding and member withdrawal', () => {
    const fresh = freshDb();
    const one = seedMember(fresh, '李同学', 'li');
    const binding = createBinding(fresh.db, {
      hostName: HOST, hostInstance: INSTANCE, containerId: A, kind: 'exclusive', linkId: one.link.id,
    });

    // A different member cannot request a release of someone else's binding.
    const two = seedMember(fresh, '张同学', 'zhang');
    expect(() => createReleaseClaim(fresh.db, {
      memberId: two.member.id, bindingId: binding.id,
    })).toThrow(/本人/);

    const release = createReleaseClaim(fresh.db, { memberId: one.member.id, bindingId: binding.id, reason: '完成' });
    expect(release.kind).toBe('release');
    const approved = approveClaim(fresh.db, release.id, 'admin', {});
    expect(approved.status).toBe('approved');
    expect(resolveContainerOwner(fresh.db, HOST, INSTANCE, A).source).toBe('unclaimed');

    // Withdraw path on a fresh claim.
    const claim = createContainerClaim(fresh.db, {
      memberId: one.member.id, hostName: HOST, hostInstance: INSTANCE, containerId: B, linkId: one.link.id,
    });
    const withdrawn = withdrawClaim(fresh.db, claim.id, one.member.id);
    expect(withdrawn.status).toBe('withdrawn');
  });

  it('rejects and revokes through the auditable methods', () => {
    const fresh = freshDb();
    const one = seedMember(fresh, '李同学', 'li');
    const claim = createContainerClaim(fresh.db, {
      memberId: one.member.id, hostName: HOST, hostInstance: INSTANCE, containerId: A, linkId: one.link.id,
    });
    expect(rejectClaim(fresh.db, claim.id, 'admin', '不是本人').status).toBe('rejected');
    expect(() => rejectClaim(fresh.db, claim.id, 'admin')).toThrow(/已处理/);

    const binding = createBinding(fresh.db, {
      hostName: HOST, hostInstance: INSTANCE, containerId: A, kind: 'exclusive', linkId: one.link.id,
    });
    const revoked = revokeBinding(fresh.db, binding.id, 'admin', '清理');
    expect(revoked.ended_at).not.toBeNull();
    expect(resolveContainerOwner(fresh.db, HOST, INSTANCE, A).source).toBe('unclaimed');
  });

  it('keys bindings by host as well as instance and container id', () => {
    const fresh = freshDb();
    const member = createMember(fresh.db, { displayName: '李同学' });
    const gpu01 = linkAccountToMember(fresh.db, HOST, 'li', member.id, 'admin');
    const gpu02 = linkAccountToMember(fresh.db, 'gpu02', 'li', member.id, 'admin');
    // Same instance + container id on two different hosts may both be bound.
    const a = createBinding(fresh.db, {
      hostName: HOST, hostInstance: INSTANCE, containerId: A, kind: 'exclusive', linkId: gpu01.id,
    });
    const b = createBinding(fresh.db, {
      hostName: 'gpu02', hostInstance: INSTANCE, containerId: A, kind: 'exclusive', linkId: gpu02.id,
    });
    expect(a.id).not.toBe(b.id);
    // The resolver only matches the requested host.
    expect(resolveContainerOwner(fresh.db, HOST, INSTANCE, A)).toMatchObject({ source: 'container' });
    expect(resolveContainerOwner(fresh.db, 'other-host', INSTANCE, A).source).toBe('unclaimed');
  });

  it('filters accounts that disappeared from the host snapshot', () => {
    const fresh = freshDb();
    const one = seedMember(fresh, '李同学', 'li', HOST);
    createBinding(fresh.db, {
      hostName: HOST, hostInstance: INSTANCE, containerId: A, kind: 'exclusive', linkId: one.link.id,
    });
    // A user-scan baseline that no longer lists `li` → the account disappeared.
    fresh.db.prepare(
      `INSERT INTO host_user_snapshot (host_name, username, uid, gid, collected_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(HOST, 'someone-else', 1001, 1001, '2026-01-01T00:00:00Z');
    expect(listHostAccounts(fresh.db, HOST)).toHaveLength(0);
    expect(listMemberContainers(fresh.db, one.member.id).accounts).toHaveLength(0);
    expect(resolveContainerOwner(fresh.db, HOST, INSTANCE, A).source).toBe('conflict');
    expect(() => createContainerClaim(fresh.db, {
      memberId: one.member.id, hostName: HOST, hostInstance: INSTANCE, containerId: B, linkId: one.link.id,
    })).toThrow(/消失|激活|过期/);
  });

  it('a direct admin binding supersedes competing pending claims', () => {
    const fresh = freshDb();
    const one = seedMember(fresh, '李同学', 'li');
    const two = seedMember(fresh, '张同学', 'zhang');
    const claim = createContainerClaim(fresh.db, {
      memberId: two.member.id, hostName: HOST, hostInstance: INSTANCE, containerId: A, linkId: two.link.id,
    });
    createBinding(fresh.db, {
      hostName: HOST, hostInstance: INSTANCE, containerId: A, kind: 'exclusive', linkId: one.link.id,
    });
    expect(listClaims(fresh.db, { status: 'all' }).find((row) => row.id === claim.id)?.status).toBe('rejected');
  });

  it('rejects a repeated approval once the resulting binding was revoked', () => {
    const fresh = freshDb();
    const one = seedMember(fresh, '李同学', 'li');
    const claim = createContainerClaim(fresh.db, {
      memberId: one.member.id, hostName: HOST, hostInstance: INSTANCE, containerId: A, linkId: one.link.id,
    });
    approveClaim(fresh.db, claim.id, 'admin', { currentName: 'vision-train' });
    const binding = fresh.db.prepare('SELECT id FROM container_bindings WHERE container_id = ?').get(A) as { id: number };
    revokeBinding(fresh.db, binding.id, 'admin', '撤销');
    expect(() => approveClaim(fresh.db, claim.id, 'admin', {})).toThrow(/变更/);
  });

  it('stores shared bindings with only a contact display name', () => {
    const fresh = freshDb();
    const shared = createBinding(fresh.db, {
      hostName: HOST, hostInstance: INSTANCE, containerId: B, kind: 'shared', displayName: '算法组',
    });
    expect(shared.member_id).toBeNull();
    expect(shared.account).toBeNull();
    expect(shared.display_name).toBe('算法组');
    expect(resolveContainerOwner(fresh.db, HOST, INSTANCE, B)).toMatchObject({
      source: 'shared', display_name: '算法组',
    });
    expect(() => createBinding(fresh.db, {
      hostName: HOST, hostInstance: INSTANCE, containerId: 'c'.repeat(64), kind: 'shared',
    })).toThrow(/联系人/);
  });
});
