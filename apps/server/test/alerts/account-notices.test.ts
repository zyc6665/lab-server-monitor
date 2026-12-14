import { afterEach, describe, expect, it } from 'vitest';

import { createWebUser } from '../../src/auth/users';
import { createMember } from '../../src/storage/members';
import {
  buildAdminSummary,
  buildMemberNotice,
  listExpiringAccounts,
  runAccountNotices,
} from '../../src/alerts/account-notices';
import type { SmtpConfig } from '../../src/alerts/mailer';
import { nowIsoUtc } from '../../src/storage/time';
import { cleanupStorageTests, freshDb } from '../storage-helpers';

afterEach(cleanupStorageTests);

const SMTP: SmtpConfig = {
  host: 'smtp.example.com',
  port: 587,
  username: 'lab',
  password: 'secret',
  useSsl: false,
  fromAddr: 'lab@example.com',
  toAddrs: ['admin@example.com'],
};

function link(
  db: ReturnType<typeof freshDb>['db'],
  input: { host: string; username: string; memberId: number; expiresAt: string },
): void {
  db.prepare(
    `INSERT INTO server_account_links
       (host_name, username, member_id, status, source, confidence, manual,
        last_seen_at, expires_at, created_at, updated_at)
     VALUES (?, ?, ?, 'confirmed', 'manual', 1, 1, ?, ?, ?, ?)`,
  ).run(input.host, input.username, input.memberId, null, input.expiresAt, nowIsoUtc(), nowIsoUtc());
}

describe('account notices', () => {
  it('finds platform and server accounts expiring inside the window', () => {
    const { db } = freshDb();
    const member = createMember(db, { displayName: '张三', email: 'zhangs@example.com' });
    createWebUser(db, { username: 'zhangs', password: 'password123', role: 'viewer', memberId: member.id, expiresAt: '2026-12-16' });
    link(db, { host: 'gpu01', username: 'zhangs', memberId: member.id, expiresAt: '2026-12-18' });
    link(db, { host: 'gpu01', username: 'old', memberId: member.id, expiresAt: '2027-06-01' });
    const rows = listExpiringAccounts(db, { now: new Date('2026-12-14T02:00:00Z'), noticeDays: 7 });
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.kind).sort()).toEqual(['platform', 'server']);
  });

  it('emails the member and one admin summary, then de-duplicates the same day', async () => {
    const { db } = freshDb();
    const member = createMember(db, { displayName: '张三', email: 'zhangs@example.com' });
    createWebUser(db, { username: 'zhangs', password: 'password123', role: 'viewer', memberId: member.id, expiresAt: '2026-12-16' });
    const sent: Array<{ to: string; subject: string }> = [];
    const options = {
      now: new Date('2026-12-14T02:00:00Z'),
      noticeDays: 7,
      resolveSmtp: () => SMTP,
      send: (_smtp: SmtpConfig, message: { to: string; subject: string }) => {
        sent.push({ to: message.to, subject: message.subject });
      },
    };
    const first = await runAccountNotices(db, options);
    expect(first).toMatch(/sent=2/);
    expect(sent.map((mail) => mail.to).sort()).toEqual(['admin@example.com', 'zhangs@example.com']);

    const second = await runAccountNotices(db, options);
    expect(second).toMatch(/sent=0/);
    expect(sent).toHaveLength(2);
  });

  it('reports when SMTP is not configured instead of failing the task', async () => {
    const { db } = freshDb();
    const member = createMember(db, { displayName: '张三', email: 'zhangs@example.com' });
    createWebUser(db, { username: 'zhangs', password: 'password123', role: 'viewer', memberId: member.id, expiresAt: '2026-12-16' });
    const result = await runAccountNotices(db, {
      now: new Date('2026-12-14T02:00:00Z'),
      noticeDays: 7,
      resolveSmtp: () => null,
      send: () => undefined,
    });
    expect(result).toMatch(/smtp not configured/);
  });

  it('builds readable member and admin messages', () => {
    const account = {
      kind: 'server' as const,
      host_name: 'gpu01',
      username: 'zhangs',
      display_name: '张三',
      email: 'zhangs@example.com',
      member_id: 1,
      expires_at: '2026-12-16',
    };
    expect(buildMemberNotice('张三', [account], 'expiring').subject).toMatch(/即将到期/);
    const admin = buildAdminSummary([account], []);
    expect(admin?.text).toContain('gpu01');
    expect(buildAdminSummary([], [])).toBeNull();
  });
});
