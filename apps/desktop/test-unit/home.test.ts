/** Home-screen routing for each role, plus the header label. */
import { describe, expect, it } from 'vitest';

import { homeFor, roleLabel } from '../src/renderer/home';
import type { Identity } from '../src/shared/types';

function identity(overrides: Partial<Identity> = {}): Identity {
  return {
    logged_in: true,
    username: 'someone',
    role: 'admin',
    scope: 'all',
    member_id: null,
    view_mode: 'admin',
    csrf_token: 'token',
    ...overrides,
  };
}

describe('homeFor', () => {
  it('sends administrators to the work queue', () => {
    expect(homeFor(identity())).toBe('admin');
  });

  it('sends operators to the fleet view', () => {
    expect(homeFor(identity({ role: 'operator' }))).toBe('operator');
  });

  it('sends members to their own servers', () => {
    expect(homeFor(identity({ role: 'viewer', scope: 'self', view_mode: 'user' }))).toBe('member');
    expect(homeFor(identity({ scope: 'self' }))).toBe('member');
    expect(homeFor(identity({ view_mode: 'user' }))).toBe('member');
  });
});

describe('roleLabel', () => {
  it('labels each identity', () => {
    expect(roleLabel(identity())).toBe('管理员');
    expect(roleLabel(identity({ role: 'operator' }))).toBe('运维');
    expect(roleLabel(identity({ role: 'viewer' }))).toBe('只读成员');
    expect(roleLabel(identity({ view_mode: 'user' }))).toBe('成员');
  });
});
