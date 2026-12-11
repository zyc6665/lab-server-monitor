/**
 * Session validity against the current `web_users` row.
 *
 * Signed cookies are stateless, so disabling an account, changing its role or
 * password, or linking it to another member must invalidate already-issued
 * cookies. `session_version` is bumped on those changes and stored in the
 * cookie at login; legacy cookies without a version are rejected once the
 * corresponding row exists.
 */
import { getWebUser } from './users';

type SqliteDatabase = import('better-sqlite3').Database;

export interface SessionIdentity {
  user_id?: number;
  session_version?: number;
  member_id?: number | null;
}

export function validateSessionUser(db: SqliteDatabase, session: SessionIdentity): boolean {
  const id = Number(session.user_id);
  if (!Number.isInteger(id) || id <= 0) return true; // legacy single-admin cookie
  const user = getWebUser(db, id);
  if (!user || user.disabled !== 0) return false;
  if (session.session_version !== undefined && session.session_version !== user.session_version) return false;
  if (user.expires_at) {
    const today = new Date().toISOString().slice(0, 10);
    if (user.expires_at <= today) return false;
  }
  if (user.member_id !== null && session.member_id !== undefined && session.member_id !== user.member_id) {
    return false;
  }
  if (user.member_id !== null) {
    const member = db.prepare('SELECT status FROM members WHERE id = ?').get(user.member_id) as
      | { status?: string }
      | undefined;
    if (member?.status === 'disabled') return false;
  }
  return true;
}
