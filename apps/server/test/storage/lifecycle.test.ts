import { afterEach, describe, expect, it } from 'vitest';

import { createWebUser } from '../../src/auth/users';
import { createMember } from '../../src/storage/members';
import {
  accountLifecycleSummary,
  expirePlatformAccounts,
  expireServerAccounts,
  listLifecycleAccounts,
  markAccountDisabled,
  markAccountEnabled,
  parseLifecycleDate,
  todayIso,
} from '../../src/storage/lifecycle';
import { nowIsoUtc } from '../../src/storage/time';
import { cleanupStorageTests, freshDb } from '../storage-helpers';

afterEach(cleanupStorageTests);

function insertLink(
  db: ReturnType<typeof freshDb>['db'],
  input: {
    host: string;
    username: string;
    memberId?: number | null;
    status?: string;
    expiresAt?: string | null;
    lastSeenAt?: string | null;
  },
): void {
  db.prepare(
    `INSERT INTO server_account_links
       (host_name, username, member_id, status, source, confidence, manual,
        last_seen_at, expires_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'manual', 1, 1, ?, ?, ?, ?)`,
  ).run(
    input.host,
    input.username,
    input.memberId ?? null,
    input.status ?? 'confirmed',
    input.lastSeenAt ?? null,
    input.expiresAt ?? null,
    nowIsoUtc(),
    nowIsoUtc(),
  );
}

describe('account lifecycle', () => {
  it('normalizes dates and uses the Shanghai calendar day', () => {
    expect(parseLifecycleDate('2026-12-31')).toBe('2026-12-31');
    expect(parseLifecycleDate('2026-12-31T23:00:00+08:00')).toBe('2026-12-31');
    expect(parseLifecycleDate('')).toBeNull();
    expect(() => parseLifecycleDate('31/12/2026')).toThrow(/YYYY-MM-DD/);
    expect(todayIso(new Date('2026-12-10T16:30:00Z'))).toBe('2026-12-11');
  });

  it('expires platform accounts and server links without deleting data', () => {
    const { db } = freshDb();
    const member = createMember(db, { displayName: '张三' });
    createWebUser(db, {
      username: 'zhangsan',
      password: 'password123',
      role: 'viewer',
      memberId: member.id,
      expiresAt: '2026-01-01',
    });
    insertLink(db, {
      host: 'gpu-1',
      username: 'zhangsan',
      memberId: member.id,
      expiresAt: '2026-01-01',
    });
    expect(expirePlatformAccounts(db, { now: new Date('2026-12-11T00:00:00Z') })).toBe(1);
    expect(expireServerAccounts(db, { now: new Date('2026-12-11T00:00:00Z') })).toBe(1);
    const user = db.prepare('SELECT disabled FROM web_users WHERE username = ?').get('zhangsan') as { disabled: number };
    expect(user.disabled).toBe(1);
    const link = db.prepare(
      'SELECT status, manual, disabled_reason, disabled_by FROM server_account_links WHERE username = ?',
    ).get('zhangsan') as { status: string; manual: number; disabled_reason: string; disabled_by: string };
    expect(link).toEqual({ status: 'ignored', manual: 1, disabled_reason: 'expired', disabled_by: 'system' });
  });

  it('summarizes expiry, orphans and inactivity', () => {
    const { db } = freshDb();
    const member = createMember(db, { displayName: '李四' });
    const old = nowIsoUtc(new Date(Date.now() - 400 * 86_400_000));
    insertLink(db, { host: 'a', username: 'expired', memberId: member.id, expiresAt: '2026-01-01' });
    insertLink(db, { host: 'a', username: 'future', memberId: member.id, expiresAt: '2026-12-20' });
    insertLink(db, { host: 'b', username: 'orphan', memberId: null, status: 'unmatched', lastSeenAt: old });
    insertLink(db, { host: 'b', username: 'dormant', memberId: member.id, lastSeenAt: old });
    const now = new Date('2026-12-11T00:00:00Z');
    const summary = accountLifecycleSummary(db, { now });
    expect(summary.account_expired).toBe(1);
    expect(summary.account_expiring).toBe(1);
    expect(summary.orphaned).toBe(1);
    expect(summary.stale).toBe(2);
    expect(summary.dormant).toBe(2);
    expect(listLifecycleAccounts(db, { now, status: 'expired' }).map((row) => row.username)).toEqual(['expired']);
    expect(listLifecycleAccounts(db, { now, status: 'orphaned' }).map((row) => row.username)).toEqual(['orphan']);
  });

  it('marks manual disable and enable without losing the account', () => {
    const { db } = freshDb();
    insertLink(db, { host: 'a', username: 'manual' });
    markAccountDisabled(db, { hostName: 'a', username: 'manual', actor: 'root', reason: 'left lab' });
    let row = db.prepare('SELECT disabled_at, disabled_reason, disabled_by FROM server_account_links').get() as {
      disabled_at: string | null;
      disabled_reason: string;
      disabled_by: string;
    };
    expect(row.disabled_reason).toBe('left lab');
    expect(row.disabled_by).toBe('root');
    expect(row.disabled_at).not.toBeNull();
    expect(listLifecycleAccounts(db, { now: new Date() , status: 'disabled' })).toHaveLength(1);
    markAccountEnabled(db, { hostName: 'a', username: 'manual' });
    row = db.prepare('SELECT disabled_at, disabled_reason, disabled_by FROM server_account_links').get() as typeof row;
    expect(row).toEqual({ disabled_at: null, disabled_reason: null, disabled_by: null });
  });
});
