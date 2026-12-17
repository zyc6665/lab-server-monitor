import { describe, expect, it, afterEach } from 'vitest';

import { createWebUser, getWebUser } from '../../src/auth/users';
import {
  addMemberAlias,
  createMember,
  getMemberAccountMap,
  linkAccountToMember,
  listMembers,
  listMemberUsernames,
  listServerAccountLinks,
  MembersError,
  reconcileMemberLinks,
  setAccountLinkManualState,
  syncUsernameAliases,
  updateMember,
} from '../../src/storage/members';
import { saveHostUserSnapshot } from '../../src/storage/users';
import { buildMyAccountsPayload } from '../../src/web/routes/users';
import type { AppConfig } from '../../src/config/config';
import { cleanupStorageTests, freshDb } from '../storage-helpers';

afterEach(cleanupStorageTests);

describe('laboratory members', () => {
  it('creates a member and keeps the platform login separate', () => {
    const { db } = freshDb();
    const member = createMember(db, { displayName: '张三', email: 'zhangsan@example.test' });
    const user = createWebUser(db, {
      username: 'zhangsan',
      password: 'password123',
      role: 'viewer',
      memberId: member.id,
    });
    expect(user.member_id).toBe(member.id);
    expect(user.scope).toBe('self');
    expect(listMembers(db)).toEqual([
      expect.objectContaining({ id: member.id, display_name: '张三', login_username: 'zhangsan' }),
    ]);
    expect(() => addMemberAlias(db, member.id, 'email', 'ZHANGSAN@example.test')).toThrow(MembersError);
  });

  it('auto-links a unique exact login and groups accounts across hosts', () => {
    const { db } = freshDb();
    const member = createMember(db, { displayName: '张三' });
    createWebUser(db, {
      username: 'zhangsan',
      password: 'password123',
      role: 'viewer',
      memberId: member.id,
    });
    saveHostUserSnapshot(db, 'gpu01', [{ username: 'zhangsan', uid: 1001, gid: 1001, shell: '/bin/bash' }]);
    saveHostUserSnapshot(db, 'gpu02', [{ username: 'zhangsan', uid: 1001, gid: 1001, shell: '/bin/bash' }]);
    const result = reconcileMemberLinks(db);
    expect(result.auto).toBe(2);
    expect(getMemberAccountMap(db, member.id)).toEqual(
      new Map([
        ['gpu01', new Set(['zhangsan'])],
        ['gpu02', new Set(['zhangsan'])],
      ]),
    );
  });

  it('marks conflicting aliases and ignores system accounts', () => {
    const { db } = freshDb();
    const a = createMember(db, { displayName: '张三' });
    const b = createMember(db, { displayName: '李四' });
    createWebUser(db, {
      username: 'zhangsan',
      password: 'password123',
      role: 'viewer',
      memberId: a.id,
    });
    addMemberAlias(db, b.id, 'username', 'zhangsan');
    saveHostUserSnapshot(db, 'gpu01', [
      { username: 'zhangsan', uid: 1001, gid: 1001, shell: '/bin/bash' },
      { username: 'root', uid: 0, gid: 0, shell: '/bin/bash' },
    ]);
    const result = reconcileMemberLinks(db);
    expect(result.conflict).toBe(1);
    expect(result.ignored).toBe(1);
  });

  it('builds the signed-in member my-accounts payload from links', () => {
    const { db } = freshDb();
    const member = createMember(db, { displayName: '张三' });
    createWebUser(db, {
      username: 'zhangsan',
      password: 'password123',
      role: 'viewer',
      memberId: member.id,
    });
    saveHostUserSnapshot(db, 'gpu01', [{ username: 'zhangsan', uid: 1001, gid: 1001, shell: '/bin/bash' }]);
    saveHostUserSnapshot(db, 'gpu02', [{ username: 'lisi', uid: 1002, gid: 1002, shell: '/bin/bash' }]);
    reconcileMemberLinks(db);
    const payload = buildMyAccountsPayload({
      db,
      config: { servers: [{ name: 'gpu01', host: '10.0.0.1' }, { name: 'gpu02', host: '10.0.0.2' }] } as AppConfig,
      memberId: member.id,
      memberName: '张三',
    });
    expect(payload.member).toBe('张三');
    expect(payload.member_id).toBe(member.id);
    expect((payload.hosts as Array<Record<string, unknown>>).map((host) => host.name)).toEqual(['gpu01']);
  });

  it('re-evaluates a manual unmatched link when aliases arrive', () => {
    const { db } = freshDb();
    saveHostUserSnapshot(db, 'gpu01', [{ username: 'zhangsan', uid: 1001, gid: 1001, shell: '/bin/bash' }]);
    reconcileMemberLinks(db);
    setAccountLinkManualState(db, 'gpu01', 'zhangsan', 'unmatched');
    const member = createMember(db, { displayName: '张三' });
    addMemberAlias(db, member.id, 'username', 'zhangsan');
    reconcileMemberLinks(db);
    const link = listServerAccountLinks(db, { host: 'gpu01' })[0];
    expect(link).toMatchObject({ status: 'auto', member_id: member.id });
  });

  it('never overwrites a manual confirmation or ignore', () => {
    const { db } = freshDb();
    const member = createMember(db, { displayName: '张三' });
    saveHostUserSnapshot(db, 'gpu01', [{ username: 'zhangsan', uid: 1001, gid: 1001, shell: '/bin/bash' }]);
    linkAccountToMember(db, 'gpu01', 'zhangsan', member.id, 'admin');
    reconcileMemberLinks(db);
    expect(getMemberAccountMap(db, member.id).get('gpu01')?.has('zhangsan')).toBe(true);

    setAccountLinkManualState(db, 'gpu01', 'zhangsan', 'ignored');
    reconcileMemberLinks(db);
    expect(getMemberAccountMap(db, member.id).size).toBe(0);
  });

  it('disabling a member locks the login and hides linked server accounts', () => {
    const { db } = freshDb();
    const member = createMember(db, { displayName: '张三' });
    const user = createWebUser(db, {
      username: 'zhangsan',
      password: 'password123',
      role: 'viewer',
      memberId: member.id,
    });
    linkAccountToMember(db, 'gpu01', 'zhangsan', member.id, 'admin');
    const before = getWebUser(db, user.id);
    expect(before?.disabled).toBe(0);

    updateMember(db, member.id, { status: 'disabled', actor: 'admin' });
    const after = getWebUser(db, user.id);
    expect(after?.disabled).toBe(1);
    expect(after?.session_version).toBe((before?.session_version ?? 0) + 1);
    const link = db.prepare(
      "SELECT status, disabled_reason, disabled_by FROM server_account_links WHERE host_name='gpu01' AND username='zhangsan'",
    ).get() as { status: string; disabled_reason: string; disabled_by: string };
    expect(link).toEqual({ status: 'ignored', disabled_reason: 'member_disabled', disabled_by: 'admin' });
    expect(getMemberAccountMap(db, member.id).size).toBe(0);

    updateMember(db, member.id, { status: 'active' });
    expect(getWebUser(db, user.id)?.disabled).toBe(1);
    expect(getMemberAccountMap(db, member.id).size).toBe(0);
  });

  it('syncs username aliases on edit: adds new names, removes deleted ones and reports conflicts', () => {
    const { db } = freshDb();
    const member = createMember(db, { displayName: '张三' });
    const other = createMember(db, { displayName: '李四' });
    createWebUser(db, {
      username: 'zhangsan',
      password: 'password123',
      role: 'viewer',
      memberId: member.id,
    });
    createWebUser(db, {
      username: 'lisi',
      password: 'password123',
      role: 'viewer',
      memberId: other.id,
    });
    const first = syncUsernameAliases(db, member.id, ['zhangs', 'zsan']);
    expect(first.conflicts).toEqual([]);
    expect(first.usernames).toEqual(['zhangsan', 'zhangs', 'zsan']);

    const second = syncUsernameAliases(db, member.id, ['zsan', 'lisi', 'wangwu']);
    expect(second.conflicts).toEqual(['lisi']);
    expect(second.removed).toEqual(['zhangs']);
    expect(second.usernames).toEqual(['zhangsan', 'zsan', 'wangwu']);
    const rows = db.prepare(
      "SELECT value FROM member_aliases WHERE member_id = ? AND kind = 'username' ORDER BY value",
    ).all(member.id) as Array<{ value: string }>;
    expect(rows.map((row) => row.value)).toEqual(['wangwu', 'zsan']);
  });

  it('hides self-registered login until an admin explicitly authorizes it via syncUsernameAliases', () => {
    const { db } = freshDb();
    const member = createMember(db, { displayName: '新人' });
    createWebUser(db, {
      username: 'fuyp',
      password: 'password123',
      role: 'viewer',
      memberId: member.id,
      selfRegistered: true,
    });
    saveHostUserSnapshot(db, 'gpu01', [{ username: 'fuyp', uid: 2000, gid: 2000, shell: '/bin/bash' }]);

    // Before admin authorization: login is not listed as a server username and never auto-links.
    expect(listMemberUsernames(db, member.id)).toEqual([]);
    reconcileMemberLinks(db);
    expect(listServerAccountLinks(db, { host: 'gpu01' }).find((row) => row.username === 'fuyp'))
      .toMatchObject({ status: 'unmatched', member_id: null });

    // Once an admin explicitly saves 'fuyp' in server_usernames, it IS recorded and matched.
    const synced = syncUsernameAliases(db, member.id, ['fuyp']);
    expect(synced.usernames).toEqual(['fuyp']);
    reconcileMemberLinks(db);
    expect(listServerAccountLinks(db, { host: 'gpu01' }).find((row) => row.username === 'fuyp'))
      .toMatchObject({ status: 'auto', member_id: member.id });
  });

});
