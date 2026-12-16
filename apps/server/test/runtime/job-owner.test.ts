import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../../src/storage/db';
import { initSchema } from '../../src/storage/schema';
import {
  createBinding, revokeBinding,
} from '../../src/storage/container-bindings';
import { emptyOwnership, loadOwnership, OwnershipIndex, resolveJobOwner } from '../../src/runtime/job-owner';
import type { LiveJob } from '../../src/runtime/telemetry';

const containerA = 'a'.repeat(64);
const containerB = 'b'.repeat(64);
const containerC = 'c'.repeat(64);

const openDbs: Array<ReturnType<typeof openDatabase>> = [];

function memoryDb(): ReturnType<typeof openDatabase> {
  const db = openDatabase(':memory:');
  initSchema(db);
  openDbs.push(db);
  return db;
}

afterEach(() => {
  for (const db of openDbs.splice(0)) {
    try { db.close(); } catch { /* closed */ }
  }
});

function job(over: Partial<LiveJob>): LiveJob {
  return { uuid: 'abc', pid: 1, user: 'root', used_mb: 1, ...over };
}

function seedMember(db: ReturnType<typeof openDatabase>): number {
  db.prepare("INSERT INTO members (display_name, status, created_at, updated_at) VALUES ('李', 'active', 'x', 'x')").run();
  return Number((db.prepare("SELECT id FROM members WHERE display_name = '李'").get() as { id: number }).id);
}

function seedLink(db: ReturnType<typeof openDatabase>, memberId: number): number {
  const info = db.prepare(`INSERT INTO server_account_links
    (host_name, username, member_id, status, source, confidence, manual, created_at, updated_at)
    VALUES ('lab', 'li', ?, 'confirmed', 'manual', 1, 1, 'x', 'x')`).run(memberId);
  // The linked account must also exist in the current host account snapshot for
  // a container binding to attribute a job.
  db.prepare("INSERT OR REPLACE INTO host_user_snapshot (host_name, username, uid, gid, collected_at) VALUES ('lab', 'li', 1001, 1001, 'x')").run();
  return Number(info.lastInsertRowid);
}

describe('job owner resolution (pure)', () => {
  it('attributes only by full container id, keeps shared as contact, never infers root', () => {
    const ownership = emptyOwnership('lab', 'inst');
    ownership.bindings.set(containerA, {
      source: 'container', member_id: 5, link_id: 9, display_name: '李', account: 'li', binding_id: 1,
    });
    ownership.bindings.set(containerB, { source: 'shared', display_name: '团队', binding_id: 2 });
    expect(resolveJobOwner(job({ container_id: containerA, container_state: 'docker' }), ownership))
      .toMatchObject({ source: 'container', member_id: 5, display_name: '李' });
    expect(resolveJobOwner(job({ container_id: containerC, container_state: 'docker' }), ownership))
      .toEqual({ source: 'unclaimed' });
    expect(resolveJobOwner(job({ container_id: containerB, container_state: 'docker' }), ownership))
      .toEqual({ source: 'shared', display_name: '团队', binding_id: 2 });
    expect(resolveJobOwner(job({ user: 'root' }), ownership)).toEqual({ source: 'unknown' });
    ownership.accounts.set('zhang', { member_id: 6, link_id: 10, display_name: '张' });
    expect(resolveJobOwner(job({ user: 'zhang' }), ownership))
      .toMatchObject({ source: 'account', member_id: 6 });
    // A docker / unreadable cgroup with no full container id is never native.
    expect(resolveJobOwner(job({ user: 'zhang', container_state: 'docker' }), ownership))
      .toEqual({ source: 'unknown' });
    expect(resolveJobOwner(job({ user: 'zhang', container_state: 'unresolved' }), ownership))
      .toEqual({ source: 'unknown' });
    expect(resolveJobOwner(job({ user: 'stranger' }), ownership)).toEqual({ source: 'unclaimed' });
  });
});

describe('job owner loading (schema v20 bindings)', () => {
  it('resolves an exclusive binding while the link is valid and drops it after revoke', () => {
    const db = memoryDb();
    const memberId = seedMember(db);
    const linkId = seedLink(db, memberId);
    createBinding(db, { hostName: 'lab', hostInstance: 'inst', containerId: containerA, kind: 'exclusive', linkId });

    const loaded = loadOwnership(db, 'lab', 'inst');
    expect(loaded.accounts.get('li')).toMatchObject({ member_id: memberId });
    expect(resolveJobOwner(job({ container_id: containerA, container_state: 'docker' }), loaded))
      .toMatchObject({ source: 'container', member_id: memberId, account: 'li' });

    const bindingId = Number((db.prepare('SELECT id FROM container_bindings').get() as { id: number }).id);
    revokeBinding(db, bindingId, 'admin', 'test');
    const after = loadOwnership(db, 'lab', 'inst');
    expect(resolveJobOwner(job({ container_id: containerA, container_state: 'docker' }), after))
      .toEqual({ source: 'unclaimed' });
  });

  it('degrades to conflict when the member is disabled and stays unknown without an instance', () => {
    const db = memoryDb();
    const memberId = seedMember(db);
    const linkId = seedLink(db, memberId);
    createBinding(db, { hostName: 'lab', hostInstance: 'inst', containerId: containerA, kind: 'exclusive', linkId });
    db.prepare("UPDATE members SET status = 'disabled' WHERE id = ?").run(memberId);
    const loaded = loadOwnership(db, 'lab', 'inst');
    expect(resolveJobOwner(job({ container_id: containerA, container_state: 'docker' }), loaded).source)
      .toBe('conflict');

    // No machine instance -> containers are never attributed.
    const noInstance = loadOwnership(db, 'lab', '');
    expect(noInstance.bindings.size).toBe(0);
  });

  it('ignores bindings from another instance', () => {
    const db = memoryDb();
    const memberId = seedMember(db);
    const linkId = seedLink(db, memberId);
    createBinding(db, { hostName: 'lab', hostInstance: 'old-instance', containerId: containerA, kind: 'exclusive', linkId });
    expect(loadOwnership(db, 'lab', 'new-instance').bindings.size).toBe(0);
  });

  it('invalidates the cache immediately on a revoke via total_changes', () => {
    const db = memoryDb();
    const memberId = seedMember(db);
    const linkId = seedLink(db, memberId);
    createBinding(db, { hostName: 'lab', hostInstance: 'inst', containerId: containerA, kind: 'exclusive', linkId });
    const index = new OwnershipIndex(db, 60_000);
    const before = index.ownership('lab', 'inst');
    expect(resolveJobOwner(job({ container_id: containerA, container_state: 'docker' }), before).source)
      .toBe('container');
    const bindingId = Number((db.prepare('SELECT id FROM container_bindings').get() as { id: number }).id);
    revokeBinding(db, bindingId, 'admin', 'test');
    // Same millisecond, well inside the TTL: the write must invalidate at once.
    const after = index.ownership('lab', 'inst');
    expect(resolveJobOwner(job({ container_id: containerA, container_state: 'docker' }), after).source)
      .toBe('unclaimed');
  });

  it('treats a transferred account link as a conflict', () => {
    const db = memoryDb();
    const memberId = seedMember(db);
    const linkId = seedLink(db, memberId);
    createBinding(db, { hostName: 'lab', hostInstance: 'inst', containerId: containerA, kind: 'exclusive', linkId });
    db.prepare("INSERT INTO members (display_name, status, created_at, updated_at) VALUES ('王', 'active', 'x', 'x')").run();
    const otherId = Number((db.prepare("SELECT id FROM members WHERE display_name = '王'").get() as { id: number }).id);
    db.prepare('UPDATE server_account_links SET member_id = ? WHERE id = ?').run(otherId, linkId);
    expect(resolveJobOwner(job({ container_id: containerA, container_state: 'docker' }), loadOwnership(db, 'lab', 'inst')).source)
      .toBe('conflict');
  });

  it('enforces account expiry to the exact timestamp', () => {
    const db = memoryDb();
    const memberId = seedMember(db);
    const linkId = seedLink(db, memberId);
    createBinding(db, { hostName: 'lab', hostInstance: 'inst', containerId: containerA, kind: 'exclusive', linkId });
    db.prepare('UPDATE server_account_links SET expires_at = ? WHERE id = ?').run('2026-12-16T11:00:00Z', linkId);
    const before = Date.parse('2026-12-16T10:00:00Z');
    expect(resolveJobOwner(job({ container_id: containerA, container_state: 'docker' }), loadOwnership(db, 'lab', 'inst', before)).source)
      .toBe('container');
    expect(resolveJobOwner(job({ container_id: containerA, container_state: 'docker' }), loadOwnership(db, 'lab', 'inst', before + 2 * 3600_000)).source)
      .toBe('conflict');
  });

  it('never attributes a shared container to a person and never trusts root', () => {
    const db = memoryDb();
    const memberId = seedMember(db);
    const linkId = seedLink(db, memberId);
    const owner = db.prepare('SELECT display_name FROM members WHERE id = ?').get(memberId) as { display_name: string };
    const shared = createBinding(db, {
      hostName: 'lab', hostInstance: 'inst', containerId: containerB, kind: 'shared', displayName: owner.display_name,
    });
    const loaded = loadOwnership(db, 'lab', 'inst');
    expect(resolveJobOwner(job({ container_id: containerB, container_state: 'docker' }), loaded))
      .toEqual({ source: 'shared', display_name: owner.display_name, binding_id: shared.id });
    expect(resolveJobOwner(job({ user: 'root', container_state: 'host' }), loaded)).toEqual({ source: 'unknown' });
    expect(linkId).toBeGreaterThan(0);
  });

  it('never attributes an account that is absent from the host user snapshot', () => {
    const db = memoryDb();
    const memberId = seedMember(db);
    seedLink(db, memberId);
    // The account vanishes from the latest host scan while the link row remains.
    db.prepare("DELETE FROM host_user_snapshot WHERE host_name = 'lab' AND username = 'li'").run();
    const loaded = loadOwnership(db, 'lab', 'inst');
    expect(loaded.accounts.has('li')).toBe(false);
    expect(resolveJobOwner(job({ user: 'li', container_state: 'host' }), loaded))
      .toEqual({ source: 'unclaimed' });
  });

  it('rejects a cached attribution once a link expires between TTL reads', () => {
    const db = memoryDb();
    const memberId = seedMember(db);
    const linkId = seedLink(db, memberId);
    createBinding(db, { hostName: 'lab', hostInstance: 'inst', containerId: containerA, kind: 'exclusive', linkId });
    const expiresAt = '2026-12-16T11:00:00Z';
    db.prepare('UPDATE server_account_links SET expires_at = ? WHERE id = ?').run(expiresAt, linkId);
    const expiryMs = Date.parse(expiresAt);
    const index = new OwnershipIndex(db, 120_000);
    // First read, well before expiry and inside one generous TTL window.
    const before = index.ownership('lab', 'inst', expiryMs - 10_000);
    expect(resolveJobOwner(job({ container_id: containerA, container_state: 'docker' }), before).source)
      .toBe('container');
    expect(resolveJobOwner(job({ user: 'li', container_state: 'host' }), before).source).toBe('account');
    // Second read is still inside the TTL and no write happened, but the exact
    // `expires_at` has now passed: the cache hit must be rejected (not reused).
    const after = index.ownership('lab', 'inst', expiryMs + 1);
    expect(resolveJobOwner(job({ container_id: containerA, container_state: 'docker' }), after).source)
      .toBe('conflict');
    expect(resolveJobOwner(job({ user: 'li', container_state: 'host' }), after).source).toBe('unclaimed');
  });
});
