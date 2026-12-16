import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/storage/dpapi', () => ({
  dpapiAvailable: () => true,
  protect: (buf: Buffer) => Buffer.from(buf),
  unprotect: (buf: Buffer) => Buffer.from(buf),
  DpapiUnavailableError: class DpapiUnavailableError extends Error {},
}));

import {
  countAdmins,
  createWebUser,
  deleteWebUser,
  ensureAdminUser,
  findWebUser,
  listWebUsers,
  syncAdminCredential,
  updateWebUser,
  verifyWebUser,
  WebUsersError,
} from '../../src/auth/users';
import { setAdminPassword } from '../../src/web/routes/auth';
import { cleanupStorageTests, freshDb } from '../storage-helpers';

afterEach(cleanupStorageTests);

describe('web_users', () => {
  it('mirrors the legacy admin credential exactly once', () => {
    const { db } = freshDb();
    ensureAdminUser(db, { username: 'root', hash: 'aa', salt: 'bb', iterations: 10 });
    ensureAdminUser(db, { username: 'root', hash: 'aa', salt: 'bb', iterations: 10 });
    expect(listWebUsers(db)).toEqual([
      {
        id: 1,
        username: 'root',
        role: 'admin',
        disabled: 0,
        created_at: expect.any(String),
        member_id: null,
        scope: 'all',
        must_change_password: 0,
        last_login_at: null,
        expires_at: null,
        session_version: 1,
      },
    ]);
    expect(findWebUser(db, 'root')?.iterations).toBe(10);
  });

  it('rejects all-scope viewers so normal members only see assigned hosts', () => {
    const { db } = freshDb();
    expect(() =>
      createWebUser(db, {
        username: 'broad',
        password: 'password123',
        role: 'viewer',
        scope: 'all',
      }),
    ).toThrowError('普通成员只能查看本人关联的服务器');
    const viewer = createWebUser(db, { username: 'narrow', password: 'password123', role: 'viewer' });
    expect(viewer.scope).toBe('self');
    expect(() => updateWebUser(db, viewer.id, { scope: 'all' })).toThrowError('普通成员只能查看本人关联的服务器');
  });

  it('creates and verifies accounts, rejecting bad passwords and disabled users', () => {
    const { db } = freshDb();
    ensureAdminUser(db, { hash: 'aa', salt: 'bb', iterations: 10 });
    const user = createWebUser(db, { username: 'viewer1', password: 'password123', role: 'viewer' });
    expect(verifyWebUser(db, 'viewer1', 'password123')?.role).toBe('viewer');
    expect(verifyWebUser(db, 'viewer1', 'wrong')).toBeNull();
    updateWebUser(db, user.id, { disabled: true });
    expect(verifyWebUser(db, 'viewer1', 'password123')).toBeNull();
  });

  it('rejects passwords longer than 256 characters but accepts the boundary', () => {
    const { db } = freshDb();
    expect(() =>
      createWebUser(db, { username: 'toolong', password: 'a'.repeat(257), role: 'viewer' }),
    ).toThrowError('密码过长（最多 256 字符）');
    const user = createWebUser(db, { username: 'boundary', password: 'a'.repeat(256), role: 'viewer' });
    expect(user.username).toBe('boundary');
  });

  it('protects the last enabled admin', () => {
    const { db } = freshDb();
    ensureAdminUser(db, { hash: 'aa', salt: 'bb', iterations: 10 });
    const admin = findWebUser(db, 'admin');
    expect(admin).not.toBeNull();
    expect(() => updateWebUser(db, admin!.id, { role: 'viewer' })).toThrow(WebUsersError);
    expect(() => updateWebUser(db, admin!.id, { disabled: true })).toThrow(/至少保留/);
    expect(() => deleteWebUser(db, admin!.id)).toThrow(/至少保留/);
    expect(countAdmins(db)).toBe(1);
  });

  it('allows demoting an admin once a second admin exists', () => {
    const { db } = freshDb();
    ensureAdminUser(db, { hash: 'aa', salt: 'bb', iterations: 10 });
    const second = createWebUser(db, { username: 'ops', password: 'password123', role: 'admin' });
    const first = findWebUser(db, 'admin')!;
    const viewer = createWebUser(db, { username: 'reader', password: 'password123', role: 'viewer' });
    updateWebUser(db, first.id, { role: 'viewer' });
    expect(countAdmins(db)).toBe(1);
    deleteWebUser(db, viewer.id);
    expect(listWebUsers(db).map((user) => user.username)).toEqual(['admin', 'ops']);
  });

  it('keeps the mirrored admin hash in sync after a legacy password change', () => {
    const { db } = freshDb();
    setAdminPassword(db, { current: null, newPassword: 'password123', username: 'admin' });
    expect(verifyWebUser(db, 'admin', 'password123')?.role).toBe('admin');
    setAdminPassword(db, { current: 'password123', newPassword: 'password456', username: 'admin' });
    expect(verifyWebUser(db, 'admin', 'password123')).toBeNull();
    expect(verifyWebUser(db, 'admin', 'password456')?.role).toBe('admin');
    syncAdminCredential(db, 'admin', { hash: 'aa', salt: 'bb', iterations: 10 });
    expect(findWebUser(db, 'admin')?.iterations).toBe(10);
  });
});
