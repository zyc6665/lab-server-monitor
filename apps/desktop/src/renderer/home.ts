/**
 * Chooses the home screen for one signed-in identity.
 *
 * The server enforces the same split: restricted `user` mode and `self` scope
 * only reach the member pages, `operator` cannot open the admin-only operation
 * center, and administrators get the live cluster overview.
 */
import type { Identity } from '../shared/types';

/** Which home screen to render. */
export type HomeKind = 'admin' | 'operator' | 'member';

/** Maps an identity to its landing surface. */
export function homeFor(identity: Identity): HomeKind {
  if (identity.view_mode === 'user' || identity.scope === 'self' || identity.role === 'viewer') {
    return 'member';
  }
  if (identity.role === 'operator') {
    return 'operator';
  }
  return 'admin';
}

/** Human label for a role, used in the header. */
export function roleLabel(identity: Identity): string {
  if (identity.view_mode === 'user') return '成员';
  switch (identity.role) {
    case 'admin':
      return '管理员';
    case 'operator':
      return '运维';
    default:
      return '只读成员';
  }
}
