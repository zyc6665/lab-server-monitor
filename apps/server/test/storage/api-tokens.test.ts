import { afterEach, describe, expect, it } from 'vitest';

import {
  API_TOKEN_PREFIX,
  ApiTokenError,
  createApiToken,
  listApiTokens,
  revokeApiToken,
  verifyApiToken,
} from '../../src/storage/api-tokens';
import { createMember } from '../../src/storage/members';
import { initSchema } from '../../src/storage/schema';
import { cleanupStorageTests, freshDb } from '../storage-helpers';

afterEach(cleanupStorageTests);

describe('api_tokens', () => {
  it('creates a one-time token and stores only its hash', () => {
    const { db } = freshDb();
    initSchema(db);
    const created = createApiToken(db, { name: 'grafana', role: 'operator', actor: 'admin' });

    expect(created.token.startsWith(API_TOKEN_PREFIX)).toBe(true);
    expect(created.record.name).toBe('grafana');
    expect(created.record.role).toBe('operator');
    const stored = db.prepare('SELECT token_hash FROM api_tokens').get() as { token_hash: string };
    expect(stored.token_hash).not.toContain(created.token);
    expect(stored.token_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(listApiTokens(db)[0]).not.toHaveProperty('token_hash');
  });

  it('verifies a live token, rejects unknown/expired tokens and revokes', () => {
    const { db } = freshDb();
    initSchema(db);
    const created = createApiToken(db, { name: 'readonly', role: 'viewer', scope: 'all' });
    expect(verifyApiToken(db, created.token, new Date('2026-01-01T00:00:00Z'))?.role).toBe('viewer');
    expect(verifyApiToken(db, 'smk_not-a-real-token')).toBeNull();

    const expiring = createApiToken(db, {
      name: 'old',
      role: 'viewer',
      scope: 'all',
      expiresAt: '2026-01-01T00:00:00Z',
    });
    expect(verifyApiToken(db, expiring.token, new Date('2026-01-02T00:00:00Z'))).toBeNull();

    expect(revokeApiToken(db, created.record.id)).toBe(true);
    expect(verifyApiToken(db, created.token)).toBeNull();
    expect(revokeApiToken(db, created.record.id)).toBe(false);
  });

  it('requires a member for self scope and validates roles', () => {
    const { db } = freshDb();
    initSchema(db);
    const member = createMember(db, { displayName: '张三' });

    expect(() => createApiToken(db, { name: 'self', role: 'viewer', scope: 'self' })).toThrow(ApiTokenError);
    const scoped = createApiToken(db, {
      name: 'self',
      role: 'viewer',
      scope: 'self',
      memberId: member.id,
    });
    expect(verifyApiToken(db, scoped.token)?.member_id).toBe(member.id);
    expect(() => createApiToken(db, { name: 'bad', role: 'owner' as never })).toThrow(ApiTokenError);
  });
});
