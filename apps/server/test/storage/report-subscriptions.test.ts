import { afterEach, describe, expect, it } from 'vitest';

import { createMember } from '../../src/storage/members';
import {
  createReportSubscription,
  deleteReportSubscription,
  listReportSubscriptions,
  ReportSubscriptionError,
  resolveReportRecipients,
  setReportSubscriptionEnabled,
} from '../../src/storage/report-subscriptions';
import { cleanupStorageTests, freshDb } from '../storage-helpers';

afterEach(cleanupStorageTests);

describe('report subscriptions', () => {
  it('creates subscriptions from member emails and toggles them', () => {
    const { db } = freshDb();
    const member = createMember(db, { displayName: '张三', email: 'PI@Example.test' });
    const row = createReportSubscription(db, { reportKind: 'weekly', memberId: member.id });
    expect(row).toMatchObject({
      report_kind: 'weekly',
      member_id: member.id,
      email: 'pi@example.test',
      enabled: true,
      display_name: '张三',
    });
    expect(setReportSubscriptionEnabled(db, row.id, false).enabled).toBe(false);
    expect(listReportSubscriptions(db, { kind: 'weekly' })).toHaveLength(1);
    expect(deleteReportSubscription(db, row.id)).toBe(true);
    expect(listReportSubscriptions(db)).toEqual([]);
  });

  it('requires a member email and rejects duplicates', () => {
    const { db } = freshDb();
    const member = createMember(db, { displayName: '无邮箱' });
    expect(() => createReportSubscription(db, { reportKind: 'daily', memberId: member.id })).toThrow(
      ReportSubscriptionError,
    );
    createReportSubscription(db, { reportKind: 'daily', email: 'ops@example.test' });
    expect(() =>
      createReportSubscription(db, { reportKind: 'daily', email: 'OPS@example.test' }),
    ).toThrow(ReportSubscriptionError);
  });

  it('merges enabled subscriptions with the configured fallback', () => {
    const { db } = freshDb();
    createReportSubscription(db, { reportKind: 'daily', email: 'a@example.test' });
    const disabled = createReportSubscription(db, { reportKind: 'daily', email: 'b@example.test' });
    setReportSubscriptionEnabled(db, disabled.id, false);
    createReportSubscription(db, { reportKind: 'weekly', email: 'weekly@example.test' });
    expect(resolveReportRecipients(db, 'daily', ['ops@example.test', 'a@example.test'])).toEqual([
      'ops@example.test',
      'a@example.test',
    ]);
  });
});
