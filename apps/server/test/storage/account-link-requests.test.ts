import { afterEach, describe, expect, it } from 'vitest';

import { createMember } from '../../src/storage/members';
import {
  approveLinkRequest,
  createLinkRequest,
  LinkRequestError,
  listLinkRequests,
  listMemberLinks,
  rejectLinkRequest,
} from '../../src/storage/account-link-requests';
import { cleanupStorageTests, freshDb } from '../storage-helpers';

afterEach(cleanupStorageTests);

describe('account link requests', () => {
  it('creates a pending request and lists it for the member and admins', () => {
    const { db } = freshDb();
    const member = createMember(db, { displayName: '张三' });
    const request = createLinkRequest(db, {
      memberId: member.id,
      hostName: 'gpu01',
      username: 'zhangs',
      note: '我的账号',
      createdBy: 'zhangs',
    });
    expect(request.status).toBe('pending');
    expect(listLinkRequests(db, { memberId: member.id })).toHaveLength(1);
    expect(listLinkRequests(db, { status: 'pending' })[0].username).toBe('zhangs');
  });

  it('rejects duplicates and invalid usernames', () => {
    const { db } = freshDb();
    const member = createMember(db, { displayName: '张三' });
    createLinkRequest(db, { memberId: member.id, hostName: 'gpu01', username: 'zhangs' });
    expect(() => createLinkRequest(db, { memberId: member.id, hostName: 'gpu01', username: 'zhangs' }))
      .toThrow(LinkRequestError);
    expect(() => createLinkRequest(db, { memberId: member.id, hostName: 'gpu01', username: 'zhang s' }))
      .toThrow(/只能包含/);
  });

  it('approving writes the link and the alias so future scans match', () => {
    const { db } = freshDb();
    const member = createMember(db, { displayName: '张三' });
    const request = createLinkRequest(db, { memberId: member.id, hostName: 'gpu01', username: 'zhangs' });
    const result = approveLinkRequest(db, request.id, 'admin');
    expect(result.request.status).toBe('approved');
    expect(result.link.member_id).toBe(member.id);
    const links = listMemberLinks(db, member.id);
    expect(links.map((link) => `${link.host_name}/${link.username}`)).toContain('gpu01/zhangs');
    const alias = db.prepare("SELECT value FROM member_aliases WHERE kind = 'username' AND member_id = ?").get(member.id) as { value: string } | undefined;
    expect(alias?.value).toBe('zhangs');
  });

  it('rejects a request and refuses to handle it twice', () => {
    const { db } = freshDb();
    const member = createMember(db, { displayName: '张三' });
    const request = createLinkRequest(db, { memberId: member.id, hostName: 'gpu01', username: 'zhangs' });
    const rejected = rejectLinkRequest(db, request.id, 'admin', '不是本人');
    expect(rejected.status).toBe('rejected');
    expect(rejected.handle_note).toBe('不是本人');
    expect(() => approveLinkRequest(db, request.id, 'admin')).toThrow(LinkRequestError);
  });
});
