/**
 * Types shared by the Electron main process and the native renderer.
 *
 * Kept dependency-free and free of Node/Electron imports so both bundles can
 * include it.
 */

/** RBAC roles, ordered `viewer < operator < admin` on the server. */
export type Role = 'admin' | 'operator' | 'viewer';

/** Data scope: the whole fleet or only the accounts linked to the member. */
export type Scope = 'all' | 'self';

/** Identity returned by `GET /api/auth/me`. */
export interface Identity {
  logged_in: true;
  username: string;
  role: Role;
  scope: Scope;
  member_id: number | null;
  view_mode: 'admin' | 'user';
  csrf_token: string;
}

/** Result of one proxied API call. */
export interface ApiResult {
  status: number;
  json: unknown;
}

/** Login outcome returned by the `auth:login` IPC channel. */
export interface LoginResult {
  ok: boolean;
  error?: string;
  identity?: Identity;
}
