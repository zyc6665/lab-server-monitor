/**
 * Laboratory-member identity and server-account linking.
 *
 * A member is a person, a web user is a login, and a server account is one
 * Linux account on one monitored host. Links are keyed by
 * `(host_name, username)` so the same person can own accounts on many hosts.
 */
import { nowIsoUtc } from './time';

type SqliteDatabase = import('better-sqlite3').Database;

export type MemberStatus = 'active' | 'disabled';
export type MemberIdentity = 'student' | 'teacher' | 'external' | 'other';
export type LinkStatus = 'unmatched' | 'auto' | 'confirmed' | 'conflict' | 'ignored';
export type LinkSource = 'login' | 'alias' | 'email' | 'student_id' | 'manual' | 'system';

export interface MemberRow {
  id: number;
  display_name: string;
  status: MemberStatus;
  email: string | null;
  student_id: string | null;
  note: string | null;
  research_group: string | null;
  cohort: string | null;
  identity: MemberIdentity | null;
  created_at: string;
  updated_at: string;
}

export interface MemberLinkedHost {
  host_name: string;
  username: string;
  status: LinkStatus;
}

export interface MemberWithLogin extends MemberRow {
  login_username: string | null;
  /** Platform login name plus every `username` alias, in insertion order. */
  usernames: string[];
  account_count: number;
  linked_hosts: MemberLinkedHost[];
  token_count: number;
}

export interface MemberAliasRow {
  id: number;
  member_id: number;
  kind: string;
  value: string;
  normalized: string;
  created_at: string;
}

export interface ServerAccountLinkRow {
  id: number;
  host_name: string;
  username: string;
  member_id: number | null;
  status: LinkStatus;
  source: LinkSource | null;
  confidence: number;
  candidate_member_ids_json: string | null;
  manual: number;
  last_seen_at: string | null;
  created_at: string;
  updated_at: string;
  confirmed_by: string | null;
  confirmed_at: string | null;
  expires_at: string | null;
  disabled_at: string | null;
  disabled_reason: string | null;
  disabled_by: string | null;
  display_name?: string | null;
}

export type MembersErrorCode =
  | 'invalid_display_name'
  | 'invalid_status'
  | 'invalid_alias'
  | 'duplicate_alias'
  | 'not_found'
  | 'invalid_link'
  | 'invalid_classification'
  | 'last_admin';

export class MembersError extends Error {
  readonly code: MembersErrorCode;
  constructor(code: MembersErrorCode, message: string) {
    super(message);
    this.name = 'MembersError';
    this.code = code;
  }
}

const ALIAS_KINDS = new Set(['username', 'email', 'student_id', 'other']);
const LINK_STATUSES: readonly LinkStatus[] = ['unmatched', 'auto', 'confirmed', 'conflict', 'ignored'];
const MEMBER_IDENTITIES: readonly MemberIdentity[] = ['student', 'teacher', 'external', 'other'];

const SYSTEM_ACCOUNTS = new Set([
  'root', 'daemon', 'bin', 'sys', 'sync', 'games', 'man', 'lp', 'mail', 'news', 'uucp',
  'proxy', 'www-data', 'backup', 'list', 'irc', 'gnats', 'nobody', 'messagebus',
  'systemd-network', 'systemd-resolve', 'sshd', 'ntp', 'postgres', 'mysql', 'redis',
  'docker', 'containerd', 'ftp', 'tss', 'pollinate',
]);

/** Normalize a username/email/alias for case-insensitive exact matching. */
export function normalizeMemberKey(value: string): string {
  return value.trim().normalize('NFKC').toLowerCase();
}

function memberStatus(value: unknown): MemberStatus {
  return value === 'disabled' ? 'disabled' : 'active';
}

function decodeMember(row: Record<string, unknown>): MemberRow {
  return {
    id: Number(row.id),
    display_name: String(row.display_name ?? ''),
    status: memberStatus(row.status),
    email: row.email == null ? null : String(row.email),
    student_id: row.student_id == null ? null : String(row.student_id),
    note: row.note == null ? null : String(row.note),
    research_group: row.research_group == null ? null : String(row.research_group),
    cohort: row.cohort == null ? null : String(row.cohort),
    identity: MEMBER_IDENTITIES.includes(String(row.identity) as MemberIdentity)
      ? String(row.identity) as MemberIdentity
      : null,
    created_at: String(row.created_at ?? ''),
    updated_at: String(row.updated_at ?? ''),
  };
}

function decodeLink(row: Record<string, unknown>): ServerAccountLinkRow {
  const status = String(row.status ?? 'unmatched');
  return {
    id: Number(row.id),
    host_name: String(row.host_name ?? ''),
    username: String(row.username ?? ''),
    member_id: row.member_id == null ? null : Number(row.member_id),
    status: (LINK_STATUSES.includes(status as LinkStatus) ? status : 'unmatched') as LinkStatus,
    source: row.source == null ? null : String(row.source) as LinkSource,
    confidence: Number(row.confidence ?? 0),
    candidate_member_ids_json: row.candidate_member_ids_json == null
      ? null
      : String(row.candidate_member_ids_json),
    manual: Number(row.manual ?? 0),
    last_seen_at: row.last_seen_at == null ? null : String(row.last_seen_at),
    created_at: String(row.created_at ?? ''),
    updated_at: String(row.updated_at ?? ''),
    confirmed_by: row.confirmed_by == null ? null : String(row.confirmed_by),
    confirmed_at: row.confirmed_at == null ? null : String(row.confirmed_at),
    expires_at: row.expires_at == null ? null : String(row.expires_at),
    disabled_at: row.disabled_at == null ? null : String(row.disabled_at),
    disabled_reason: row.disabled_reason == null ? null : String(row.disabled_reason),
    disabled_by: row.disabled_by == null ? null : String(row.disabled_by),
    display_name: row.display_name == null ? null : String(row.display_name),
  };
}

export interface MemberFilter {
  identity?: MemberIdentity | null;
  cohort?: string | null;
  researchGroup?: string | null;
  query?: string | null;
}

export function listMembers(db: SqliteDatabase, filter: MemberFilter = {}): MemberWithLogin[] {
  const rows = db.prepare(
    `SELECT m.*, w.username AS login_username, w.self_registered AS login_self_registered,
       (SELECT COUNT(*) FROM server_account_links l
         WHERE l.member_id = m.id AND l.status IN ('auto','confirmed')) AS account_count
     FROM members m
     LEFT JOIN web_users w ON w.member_id = m.id
     ORDER BY m.display_name COLLATE NOCASE, m.id`,
  ).all() as Array<Record<string, unknown>>;
  const aliasRows = db.prepare(
    "SELECT member_id, value FROM member_aliases WHERE kind = 'username' ORDER BY id",
  ).all() as Array<{ member_id: number; value: string }>;
  const aliasesByMember = new Map<number, string[]>();
  for (const alias of aliasRows) {
    const list = aliasesByMember.get(Number(alias.member_id)) ?? [];
    list.push(String(alias.value));
    aliasesByMember.set(Number(alias.member_id), list);
  }
  const linkRows = db.prepare(
    `SELECT member_id, host_name, username, status
       FROM server_account_links
      WHERE member_id IS NOT NULL AND status IN ('auto', 'confirmed')
      ORDER BY host_name, username`,
  ).all() as Array<{ member_id: number; host_name: string; username: string; status: string }>;
  const hostsByMember = new Map<number, MemberLinkedHost[]>();
  for (const link of linkRows) {
    const mid = Number(link.member_id);
    const list = hostsByMember.get(mid) ?? [];
    list.push({
      host_name: String(link.host_name),
      username: String(link.username),
      status: (LINK_STATUSES.includes(link.status as LinkStatus) ? link.status : 'auto') as LinkStatus,
    });
    hostsByMember.set(mid, list);
  }
  const tokenCountByMember = new Map<number, number>();
  try {
    const tokenRows = db.prepare(
      'SELECT member_id, COUNT(*) AS c FROM api_tokens WHERE member_id IS NOT NULL GROUP BY member_id',
    ).all() as Array<{ member_id: number; c: number }>;
    for (const tokenRow of tokenRows) {
      tokenCountByMember.set(Number(tokenRow.member_id), Number(tokenRow.c));
    }
  } catch {
    // Legacy schemas without api_tokens default to 0.
  }
  const needle = (filter.query ?? '').trim().toLowerCase();
  const cohort = (filter.cohort ?? '').trim();
  const researchGroup = (filter.researchGroup ?? '').trim();
  return rows
    .map((row) => {
      const mid = Number(row.id);
      const login = row.login_username == null ? null : String(row.login_username);
      const loginAutoMatch = login !== null && Number(row.login_self_registered ?? 0) === 0;
      const usernames = Array.from(new Set(
        [loginAutoMatch ? login : null, ...(aliasesByMember.get(mid) ?? [])]
          .filter((name): name is string => Boolean(name)),
      ));
      const linkedHosts = hostsByMember.get(mid) ?? [];
      return {
        ...decodeMember(row),
        login_username: login,
        usernames,
        account_count: Number(row.account_count ?? linkedHosts.length),
        linked_hosts: linkedHosts,
        token_count: tokenCountByMember.get(mid) ?? 0,
      };
    })
    .filter((member) => {
      if (filter.identity && member.identity !== filter.identity) return false;
      if (cohort && member.cohort !== cohort) return false;
      if (researchGroup && member.research_group !== researchGroup) return false;
      if (needle) {
        const haystack = [
          member.display_name,
          member.email ?? '',
          member.student_id ?? '',
          member.research_group ?? '',
          member.cohort ?? '',
          ...member.usernames,
        ].join(' ').toLowerCase();
        if (!haystack.includes(needle)) return false;
      }
      return true;
    });
}

export function getMember(db: SqliteDatabase, id: number): MemberRow | null {
  const row = db.prepare('SELECT * FROM members WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return row ? decodeMember(row) : null;
}

export interface CreateMemberInput {
  displayName: unknown;
  email?: unknown;
  studentId?: unknown;
  note?: unknown;
  status?: unknown;
  researchGroup?: unknown;
  cohort?: unknown;
  identity?: unknown;
}

function validateDisplayName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > 128) {
    throw new MembersError('invalid_display_name', '成员姓名不能为空且不超过 128 个字符');
  }
  return name;
}

function optionalText(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text === '' ? null : text;
}

function optionalClassification(value: unknown, label: string): string | null {
  const text = optionalText(value);
  if (text !== null && text.length > 64) {
    throw new MembersError('invalid_classification', `${label}不能超过 64 个字符`);
  }
  return text;
}

function memberIdentity(value: unknown): MemberIdentity | null {
  const text = optionalText(value);
  if (text === null) return null;
  if (!MEMBER_IDENTITIES.includes(text as MemberIdentity)) {
    throw new MembersError('invalid_classification', '成员身份无效');
  }
  return text as MemberIdentity;
}

export function createMember(db: SqliteDatabase, input: CreateMemberInput): MemberRow {
  const displayName = validateDisplayName(input.displayName);
  const status = input.status === undefined ? 'active' : memberStatus(input.status);
  if (input.status !== undefined && input.status !== 'active' && input.status !== 'disabled') {
    throw new MembersError('invalid_status', '成员状态无效');
  }
  const at = nowIsoUtc();
  const email = optionalText(input.email);
  const studentId = optionalText(input.studentId);
  const researchGroup = optionalClassification(input.researchGroup, '课题组');
  const cohort = optionalClassification(input.cohort, '年级');
  const identity = memberIdentity(input.identity);
  const id = db.transaction(() => {
    const info = db.prepare(
      `INSERT INTO members (
         display_name, status, email, student_id, note,
         research_group, cohort, identity, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      displayName, status, email, studentId, optionalText(input.note),
      researchGroup, cohort, identity, at, at,
    );
    const memberId = Number(info.lastInsertRowid);
    const alias = db.prepare(
      `INSERT OR IGNORE INTO member_aliases (member_id, kind, value, normalized, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    if (email) alias.run(memberId, 'email', email, normalizeMemberKey(email), at);
    if (studentId) alias.run(memberId, 'student_id', studentId, normalizeMemberKey(studentId), at);
    return memberId;
  })();
  return getMember(db, id) as MemberRow;
}

export interface UpdateMemberInput {
  /** Admin performing the change, recorded on automatically disabled links. */
  actor?: string;
  displayName?: unknown;
  email?: unknown;
  studentId?: unknown;
  note?: unknown;
  status?: unknown;
  /** When re-enabling a disabled member, also restore platform login & member_disabled links. */
  restoreAccess?: boolean;
  researchGroup?: unknown;
  cohort?: unknown;
  identity?: unknown;
}

function assertMemberDoesNotRemoveLastAdmin(db: SqliteDatabase, memberId: number): void {
  const boundAdmins = db.prepare(
    "SELECT COUNT(*) AS c FROM web_users WHERE member_id = ? AND role = 'admin' AND disabled = 0",
  ).get(memberId) as { c: number };
  if (Number(boundAdmins.c) === 0) return;
  const totalAdmins = db.prepare(
    "SELECT COUNT(*) AS c FROM web_users WHERE role = 'admin' AND disabled = 0",
  ).get() as { c: number };
  if (Number(totalAdmins.c) <= Number(boundAdmins.c)) {
    throw new MembersError('last_admin', '该成员关联了唯一启用的管理员账号，无法停用或删除');
  }
}

export function updateMember(db: SqliteDatabase, id: number, input: UpdateMemberInput): MemberRow {
  const current = getMember(db, id);
  if (!current) throw new MembersError('not_found', '成员不存在');
  const displayName = input.displayName === undefined ? current.display_name : validateDisplayName(input.displayName);
  const status = input.status === undefined ? current.status : memberStatus(input.status);
  if (input.status !== undefined && input.status !== 'active' && input.status !== 'disabled') {
    throw new MembersError('invalid_status', '成员状态无效');
  }
  const researchGroup = input.researchGroup === undefined
    ? current.research_group
    : optionalClassification(input.researchGroup, '课题组');
  const cohort = input.cohort === undefined
    ? current.cohort
    : optionalClassification(input.cohort, '年级');
  const identity = input.identity === undefined ? current.identity : memberIdentity(input.identity);
  if (status === 'disabled' && current.status !== 'disabled') {
    assertMemberDoesNotRemoveLastAdmin(db, id);
  }
  const at = nowIsoUtc();
  const tx = db.transaction(() => {
    db.prepare(
      `UPDATE members
          SET display_name = ?, status = ?, email = ?, student_id = ?, note = ?,
              research_group = ?, cohort = ?, identity = ?, updated_at = ?
        WHERE id = ?`,
    ).run(
      displayName,
      status,
      input.email === undefined ? current.email : optionalText(input.email),
      input.studentId === undefined ? current.student_id : optionalText(input.studentId),
      input.note === undefined ? current.note : optionalText(input.note),
      researchGroup,
      cohort,
      identity,
      at,
      id,
    );
    if (status === 'disabled' && current.status !== 'disabled') {
      // Disabling the person locks the platform login, revokes their API
      // tokens, and removes every server account from their visible scope.
      db.prepare(
        `UPDATE web_users
            SET disabled = 1, session_version = session_version + 1
          WHERE member_id = ?`,
      ).run(id);
      db.prepare(
        `UPDATE server_account_links
            SET status = 'ignored', manual = 1, disabled_at = ?,
                disabled_reason = 'member_disabled', disabled_by = ?, updated_at = ?
          WHERE member_id = ? AND status != 'ignored'`,
      ).run(at, input.actor ?? 'system', at, id);
      try {
        db.prepare('DELETE FROM api_tokens WHERE member_id = ?').run(id);
      } catch {
        // Legacy schemas without api_tokens can safely skip.
      }
    } else if (status === 'active' && current.status === 'disabled' && input.restoreAccess === true) {
      db.prepare(
        `UPDATE web_users
            SET disabled = 0, session_version = session_version + 1
          WHERE member_id = ? AND disabled = 1`,
      ).run(id);
      db.prepare(
        `UPDATE server_account_links
            SET status = 'confirmed', disabled_at = NULL, disabled_reason = NULL,
                disabled_by = NULL, updated_at = ?
          WHERE member_id = ? AND status = 'ignored' AND disabled_reason = 'member_disabled'`,
      ).run(at, id);
    }
  });
  tx();
  return getMember(db, id) as MemberRow;
}

export interface DeleteMemberOptions {
  /** What to do with a linked platform login: keep unbound (default), disable, or delete. */
  webUserAction?: 'unlink' | 'disable' | 'delete';
}

export function deleteMember(
  db: SqliteDatabase,
  id: number,
  options: DeleteMemberOptions = {},
): void {
  if (!getMember(db, id)) throw new MembersError('not_found', '成员不存在');
  const action = options.webUserAction ?? 'unlink';
  if (action === 'disable' || action === 'delete') {
    assertMemberDoesNotRemoveLastAdmin(db, id);
  }
  const tx = db.transaction(() => {
    db.prepare(
      `UPDATE server_account_links
          SET member_id = NULL, status = 'unmatched', source = NULL, confidence = 0,
              manual = 0, candidate_member_ids_json = NULL, updated_at = ?
        WHERE member_id = ?`,
    ).run(nowIsoUtc(), id);
    if (action === 'delete') {
      db.prepare('DELETE FROM web_users WHERE member_id = ?').run(id);
    } else if (action === 'disable') {
      db.prepare(
        'UPDATE web_users SET member_id = NULL, disabled = 1, session_version = session_version + 1 WHERE member_id = ?',
      ).run(id);
    } else {
      db.prepare(
        'UPDATE web_users SET member_id = NULL, session_version = session_version + 1 WHERE member_id = ?',
      ).run(id);
    }
    try {
      db.prepare('DELETE FROM api_tokens WHERE member_id = ?').run(id);
    } catch {
      // Legacy schemas without api_tokens can safely skip.
    }
    db.prepare('DELETE FROM member_aliases WHERE member_id = ?').run(id);
    db.prepare('DELETE FROM members WHERE id = ?').run(id);
  });
  tx();
}

/** Login names and username aliases that may be used as Linux account names. */
export function listMemberUsernames(db: SqliteDatabase, memberId: number): string[] {
  const names: string[] = [];
  const login = db.prepare('SELECT username, self_registered FROM web_users WHERE member_id = ?').get(memberId) as
    | { username?: string; self_registered?: number }
    | undefined;
  // Self-registered logins are not automatic server-account match keys; they
  // only appear once explicitly approved into `member_aliases` by an admin.
  if (login?.username && Number(login.self_registered ?? 0) === 0) {
    names.push(String(login.username));
  }
  const aliases = db.prepare(
    "SELECT value FROM member_aliases WHERE member_id = ? AND kind = 'username' ORDER BY id",
  ).all(memberId) as Array<{ value?: string }>;
  for (const alias of aliases) {
    if (alias.value) names.push(String(alias.value));
  }
  return Array.from(new Set(names.map((name) => name.trim()).filter(Boolean)));
}

export function listMemberAliases(db: SqliteDatabase, memberId: number): MemberAliasRow[] {
  return (db.prepare(
    'SELECT id, member_id, kind, value, normalized, created_at FROM member_aliases WHERE member_id = ? ORDER BY kind, value',
  ).all(memberId) as Array<Record<string, unknown>>).map((row) => ({
    id: Number(row.id),
    member_id: Number(row.member_id),
    kind: String(row.kind),
    value: String(row.value),
    normalized: String(row.normalized),
    created_at: String(row.created_at),
  }));
}

export function addMemberAlias(
  db: SqliteDatabase,
  memberId: number,
  kindValue: unknown,
  value: unknown,
): MemberAliasRow {
  if (!getMember(db, memberId)) throw new MembersError('not_found', '成员不存在');
  const kind = String(kindValue ?? '').trim();
  if (!ALIAS_KINDS.has(kind)) throw new MembersError('invalid_alias', '别名类型无效');
  const raw = String(value ?? '').trim();
  if (!raw || raw.length > 256) throw new MembersError('invalid_alias', '别名不能为空且不超过 256 个字符');
  const normalized = normalizeMemberKey(raw);
  const exists = db.prepare('SELECT 1 FROM member_aliases WHERE kind = ? AND normalized = ?').get(kind, normalized);
  if (exists) throw new MembersError('duplicate_alias', '该别名已被其他成员使用');
  const at = nowIsoUtc();
  const info = db.prepare(
    'INSERT INTO member_aliases (member_id, kind, value, normalized, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(memberId, kind, raw, normalized, at);
  return listMemberAliases(db, memberId).find((alias) => alias.id === Number(info.lastInsertRowid)) as MemberAliasRow;
}

export function deleteMemberAlias(db: SqliteDatabase, memberId: number, aliasId: number): void {
  db.prepare('DELETE FROM member_aliases WHERE id = ? AND member_id = ?').run(aliasId, memberId);
}

/**
 * Splits a free-form list (`"zhangs, lisi"`, `"zhangs\nlisi"`, or an array)
 * into trimmed, unique server login names.
 */
export function parseUsernameList(value: unknown): string[] {
  const parts = Array.isArray(value) ? value : String(value ?? '').split(/[,，;；、\/\s]+/);
  const names: string[] = [];
  for (const part of parts) {
    const name = String(part ?? '').trim();
    if (!name || name.length > 64) continue;
    if (!names.some((item) => normalizeMemberKey(item) === normalizeMemberKey(name))) names.push(name);
  }
  return names;
}

/**
 * Records server login names as `username` aliases so the next reconcile can
 * match the Linux accounts on every host. Names already owned by another
 * member or login are reported as conflicts and left untouched.
 */
export function addUsernameAliases(
  db: SqliteDatabase,
  memberId: number,
  values: unknown,
): { usernames: string[]; conflicts: string[] } {
  if (!getMember(db, memberId)) throw new MembersError('not_found', '成员不存在');
  const names = parseUsernameList(values);
  const at = nowIsoUtc();
  const conflicts: string[] = [];
  const insert = db.prepare(
    `INSERT OR IGNORE INTO member_aliases (member_id, kind, value, normalized, created_at)
     VALUES (?, 'username', ?, ?, ?)`,
  );
  for (const name of names) {
    const normalized = normalizeMemberKey(name);
    const owner = db.prepare(
      "SELECT member_id FROM member_aliases WHERE kind = 'username' AND normalized = ?",
    ).get(normalized) as { member_id?: number } | undefined;
    if (owner && Number(owner.member_id) !== memberId) {
      conflicts.push(name);
      continue;
    }
    const loginOwner = db.prepare(
      'SELECT id, member_id FROM web_users WHERE lower(username) = ?',
    ).get(normalized) as { member_id?: number | null } | undefined;
    if (loginOwner && Number(loginOwner.member_id) !== memberId) {
      conflicts.push(name);
      continue;
    }
    if (!owner) insert.run(memberId, name, normalized, at);
  }
  return { usernames: listMemberUsernames(db, memberId), conflicts };
}

export interface SyncAliasesResult {
  usernames: string[];
  conflicts: string[];
  removed: string[];
}

/**
 * Replaces a member's `username` aliases with exactly the names from an
 * account edit form: new aliases are added, aliases omitted from the form are
 * removed, and names owned by another member or login are reported as conflicts
 * without being written.
 *
 * The member's own platform login stays in `web_users` even if it is removed
 * here; for self-registered logins it is never written as an alias so it can
 * never become an auto-link key (schema-v21 security invariant).
 */
export function syncUsernameAliases(
  db: SqliteDatabase,
  memberId: number,
  values: unknown,
): SyncAliasesResult {
  if (!getMember(db, memberId)) throw new MembersError('not_found', '成员不存在');
  const names = parseUsernameList(values);
  const conflicts: string[] = [];
  const removed: string[] = [];
  const at = nowIsoUtc();
  const tx = db.transaction(() => {
    const logins = db.prepare(
      'SELECT username, self_registered FROM web_users WHERE member_id = ?',
    ).all(memberId) as Array<{ username?: string; self_registered?: number }>;
    // Admin-created logins are already automatic match keys; self-registered
    // logins are NOT, so an admin explicitly typing the same name here must
    // still be able to write it into `member_aliases`.
    const autoLoginNames = new Set(
      logins.filter((row) => Number(row.self_registered ?? 0) === 0)
        .map((row) => normalizeMemberKey(String(row.username ?? ''))),
    );
    const existingRows = db.prepare(
      "SELECT id, value, normalized FROM member_aliases WHERE member_id = ? AND kind = 'username' ORDER BY id",
    ).all(memberId) as Array<{ id: number; value: string; normalized: string }>;
    const existing = new Set(existingRows.map((row) => String(row.normalized)));
    const keepExisting = new Set<string>();
    const accepted: string[] = [];
    for (const name of names) {
      const normalized = normalizeMemberKey(name);
      if (autoLoginNames.has(normalized)) {
        // Admin-created login is already an automatic match key; keep an
        // existing alias row if present, without inserting a redundant one.
        if (existing.has(normalized)) keepExisting.add(normalized);
        continue;
      }
      const aliasOwner = db.prepare(
        "SELECT member_id FROM member_aliases WHERE kind = 'username' AND normalized = ?",
      ).get(normalized) as { member_id?: number } | undefined;
      if (aliasOwner && Number(aliasOwner.member_id) !== memberId) {
        conflicts.push(name);
        continue;
      }
      const loginOwner = db.prepare(
        'SELECT member_id FROM web_users WHERE lower(username) = ?',
      ).get(normalized) as { member_id?: number | null } | undefined;
      if (loginOwner && Number(loginOwner.member_id) !== memberId) {
        conflicts.push(name);
        continue;
      }
      accepted.push(name);
    }
    const keep = new Set([...keepExisting, ...accepted.map((name) => normalizeMemberKey(name))]);
    const remove = db.prepare('DELETE FROM member_aliases WHERE id = ?');
    for (const row of existingRows) {
      if (!keep.has(String(row.normalized))) {
        remove.run(row.id);
        removed.push(String(row.value));
      }
    }
    const insert = db.prepare(
      `INSERT OR IGNORE INTO member_aliases (member_id, kind, value, normalized, created_at)
       VALUES (?, 'username', ?, ?, ?)`,
    );
    for (const name of accepted) {
      const normalized = normalizeMemberKey(name);
      if (!existing.has(normalized)) insert.run(memberId, name, normalized, at);
    }
  });
  tx();
  return {
    usernames: listMemberUsernames(db, memberId),
    conflicts: Array.from(new Set(conflicts)),
    removed,
  };
}

export interface ListLinksOptions {
  status?: LinkStatus | 'all';
  host?: string;
  memberId?: number;
}

export function listServerAccountLinks(db: SqliteDatabase, opts: ListLinksOptions = {}): ServerAccountLinkRow[] {
  const clauses: string[] = [];
  const values: Array<string | number> = [];
  if (opts.status && opts.status !== 'all') {
    clauses.push('l.status = ?');
    values.push(opts.status);
  }
  if (opts.host && opts.host.trim() !== '') {
    clauses.push('l.host_name = ?');
    values.push(opts.host.trim());
  }
  if (opts.memberId !== undefined) {
    clauses.push('l.member_id = ?');
    values.push(opts.memberId);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db.prepare(
    `SELECT l.*, m.display_name
       FROM server_account_links l
       LEFT JOIN members m ON m.id = l.member_id
       ${where}
      ORDER BY CASE l.status
                 WHEN 'conflict' THEN 0 WHEN 'unmatched' THEN 1 WHEN 'auto' THEN 2
                 WHEN 'confirmed' THEN 3 ELSE 4 END,
               l.host_name, l.username`,
  ).all(...values) as Array<Record<string, unknown>>;
  return rows.map(decodeLink);
}

export interface LinkStatusCounts {
  total: number;
  auto: number;
  conflict: number;
  unmatched: number;
  confirmed: number;
  ignored: number;
}

/** Status counts for the account-match page, optionally limited to one host. */
export function countServerAccountLinks(db: SqliteDatabase, opts: { host?: string } = {}): LinkStatusCounts {
  const counts: LinkStatusCounts = { total: 0, auto: 0, conflict: 0, unmatched: 0, confirmed: 0, ignored: 0 };
  const host = String(opts.host ?? '').trim();
  try {
    const rows = (host
      ? db.prepare('SELECT status, COUNT(*) AS count FROM server_account_links WHERE host_name = ? GROUP BY status').all(host)
      : db.prepare('SELECT status, COUNT(*) AS count FROM server_account_links GROUP BY status').all()
    ) as Array<{ status?: unknown; count?: unknown }>;
    for (const row of rows) {
      const status = String(row.status ?? '');
      const count = Number(row.count ?? 0);
      counts.total += count;
      if (status === 'auto' || status === 'conflict' || status === 'unmatched' || status === 'confirmed' || status === 'ignored') {
        counts[status] += count;
      }
    }
  } catch (err) {
    if (!(err instanceof Error) || !/no such table/i.test(err.message)) throw err;
  }
  return counts;
}

function isSystemAccount(username: string, uid: unknown, shell: unknown): boolean {
  const name = normalizeMemberKey(username);
  if (SYSTEM_ACCOUNTS.has(name)) return true;
  const numericUid = Number(uid);
  if (Number.isFinite(numericUid) && numericUid < 1000) return true;
  const value = String(shell ?? '').toLowerCase();
  return value.includes('nologin') || value.endsWith('/false') || value === 'false';
}

interface CandidateIndex {
  byKey: Map<string, Map<number, LinkSource>>;
  loginKeys: Set<string>;
}

function buildCandidateIndex(db: SqliteDatabase): CandidateIndex {
  const byKey = new Map<string, Map<number, LinkSource>>();
  const loginKeys = new Set<string>();
  const add = (key: string, memberId: number, source: LinkSource): void => {
    const normalized = normalizeMemberKey(key);
    if (!normalized) return;
    let members = byKey.get(normalized);
    if (!members) {
      members = new Map();
      byKey.set(normalized, members);
    }
    if (!members.has(memberId)) members.set(memberId, source);
  };

  // Platform login usernames are a server-account match key, EXCEPT for
  // self-registered accounts: an invite-code registrant chooses their own login
  // name, so treating it as a key would let anyone auto-link to an existing
  // Linux account of the same name (horizontal privilege escalation). Admin /
  // legacy accounts have self_registered = 0 and keep the historical behaviour.
  const logins = db.prepare(
    `SELECT w.username, w.member_id
       FROM web_users w JOIN members m ON m.id = w.member_id
      WHERE m.status = 'active' AND w.disabled = 0 AND w.member_id IS NOT NULL
        AND COALESCE(w.self_registered, 0) = 0`,
  ).all() as Array<{ username: string; member_id: number }>;
  for (const row of logins) {
    loginKeys.add(normalizeMemberKey(row.username));
    add(row.username, Number(row.member_id), 'login');
  }

  const aliases = db.prepare(
    `SELECT a.value, a.kind, a.member_id
       FROM member_aliases a JOIN members m ON m.id = a.member_id
      WHERE m.status = 'active'`,
  ).all() as Array<{ value: string; kind: string; member_id: number }>;
  for (const row of aliases) {
    const source: LinkSource = row.kind === 'email' ? 'email' : row.kind === 'student_id' ? 'student_id' : 'alias';
    add(row.value, Number(row.member_id), source);
  }
  const profiles = db.prepare(
    `SELECT id, email, student_id FROM members
      WHERE status = 'active' AND (email IS NOT NULL OR student_id IS NOT NULL)`,
  ).all() as Array<{ id: number; email: string | null; student_id: string | null }>;
  for (const row of profiles) {
    if (row.email) add(row.email, Number(row.id), 'email');
    if (row.student_id) add(row.student_id, Number(row.id), 'student_id');
  }
  return { byKey, loginKeys };
}

export interface ReconcileResult {
  total: number;
  auto: number;
  unmatched: number;
  conflict: number;
  ignored: number;
  confirmed: number;
}

/**
 * Recompute automatic links from the current snapshots and member aliases.
 *
 * Manual confirmations and ignores are never overwritten. Accounts that no
 * longer exist are kept for auditing (`last_seen_at` stops advancing).
 */
export function reconcileMemberLinks(db: SqliteDatabase): ReconcileResult {
  const accounts = db.prepare(
    `SELECT s.host_name, s.username, s.uid, s.shell
       FROM host_user_snapshot s
     UNION ALL
     SELECT b.host_name, b.username, b.uid, b.shell
       FROM host_user_baseline b
      WHERE NOT EXISTS (
        SELECT 1 FROM host_user_snapshot s2
         WHERE s2.host_name = b.host_name AND s2.username = b.username
      )`,
  ).all() as Array<{ host_name: string; username: string; uid: number | null; shell: string | null }>;

  const existing = new Map<string, ServerAccountLinkRow>();
  for (const link of listServerAccountLinks(db)) {
    existing.set(`${link.host_name}\u0000${link.username}`, link);
  }
  const index = buildCandidateIndex(db);
  const at = nowIsoUtc();
  const upsert = db.prepare(
    `INSERT INTO server_account_links
       (host_name, username, member_id, status, source, confidence,
        candidate_member_ids_json, manual, last_seen_at, created_at, updated_at,
        confirmed_by, confirmed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(host_name, username) DO UPDATE SET
       member_id = excluded.member_id, status = excluded.status, source = excluded.source,
       confidence = excluded.confidence, candidate_member_ids_json = excluded.candidate_member_ids_json,
       manual = excluded.manual, last_seen_at = excluded.last_seen_at,
       updated_at = excluded.updated_at, confirmed_by = excluded.confirmed_by,
       confirmed_at = excluded.confirmed_at`,
  );
  const counts: ReconcileResult = { total: accounts.length, auto: 0, unmatched: 0, conflict: 0, ignored: 0, confirmed: 0 };

  const tx = db.transaction(() => {
    for (const account of accounts) {
      const key = `${account.host_name}\u0000${account.username}`;
      const previous = existing.get(key);
      if (previous && previous.manual === 1 && (previous.status === 'confirmed' || previous.status === 'ignored')) {
        // Hard manual decisions win; a manual "unmatched" is re-evaluated on demand.
        db.prepare('UPDATE server_account_links SET last_seen_at = ?, updated_at = ? WHERE id = ?')
          .run(at, at, previous.id);
        counts[previous.status] += 1;
        continue;
      }

      let status: LinkStatus;
      let memberId: number | null = null;
      let source: LinkSource | null = null;
      let confidence = 0;
      let candidates: number[] = [];

      if (isSystemAccount(account.username, account.uid, account.shell)) {
        status = 'ignored';
        source = 'system';
      } else {
        const matches = index.byKey.get(normalizeMemberKey(account.username));
        if (matches && matches.size === 1) {
          const [onlyMember, matchSource] = [...matches.entries()][0];
          status = 'auto';
          memberId = onlyMember;
          source = matchSource;
          confidence = 1;
        } else if (matches && matches.size > 1) {
          status = 'conflict';
          candidates = [...matches.keys()].sort((a, b) => a - b);
        } else {
          status = 'unmatched';
        }
      }

      upsert.run(
        account.host_name,
        account.username,
        memberId,
        status,
        source,
        confidence,
        candidates.length ? JSON.stringify(candidates) : null,
        0,
        at,
        at,
        at,
        null,
        null,
      );
      counts[status] += 1;
    }
  });
  tx();
  return counts;
}

export function linkAccountToMember(
  db: SqliteDatabase,
  hostName: string,
  username: string,
  memberId: number,
  actor: string | null,
): ServerAccountLinkRow {
  if (!getMember(db, memberId)) throw new MembersError('not_found', '成员不存在');
  const host = hostName.trim();
  const account = username.trim();
  if (!host || !account) throw new MembersError('invalid_link', '主机名和服务器账号不能为空');
  const at = nowIsoUtc();
  db.prepare(
    `INSERT INTO server_account_links
       (host_name, username, member_id, status, source, confidence,
        candidate_member_ids_json, manual, last_seen_at, created_at, updated_at,
        confirmed_by, confirmed_at)
     VALUES (?, ?, ?, 'confirmed', 'manual', 1, NULL, 1, ?, ?, ?, ?, ?)
     ON CONFLICT(host_name, username) DO UPDATE SET
       member_id = excluded.member_id, status = 'confirmed', source = 'manual',
       confidence = 1, candidate_member_ids_json = NULL, manual = 1,
       updated_at = excluded.updated_at, confirmed_by = excluded.confirmed_by,
       confirmed_at = excluded.confirmed_at`,
  ).run(host, account, memberId, at, at, at, actor, at);
  return listServerAccountLinks(db, { host, memberId }).find((link) => link.username === account) as ServerAccountLinkRow;
}

export function setAccountLinkManualState(
  db: SqliteDatabase,
  hostName: string,
  username: string,
  status: 'ignored' | 'unmatched',
): void {
  const at = nowIsoUtc();
  db.prepare(
    `UPDATE server_account_links
        SET member_id = NULL, status = ?, source = 'manual', confidence = 0,
            candidate_member_ids_json = NULL, manual = 1, updated_at = ?
      WHERE host_name = ? AND username = ?`,
  ).run(status, at, hostName.trim(), username.trim());
}

/** Account usernames grouped by host for one member, for `/my` and scope filters. */
export function getMemberAccountMap(db: SqliteDatabase, memberId: number): Map<string, Set<string>> {
  const rows = db.prepare(
    `SELECT host_name, username FROM server_account_links
      WHERE member_id = ? AND status IN ('auto','confirmed')`,
  ).all(memberId) as Array<{ host_name: string; username: string }>;
  const map = new Map<string, Set<string>>();
  for (const row of rows) {
    let set = map.get(row.host_name);
    if (!set) {
      set = new Set();
      map.set(row.host_name, set);
    }
    set.add(row.username);
  }
  return map;
}

export function getMemberByLogin(db: SqliteDatabase, userId: number): MemberRow | null {
  const row = db.prepare(
    `SELECT m.* FROM members m JOIN web_users w ON w.member_id = m.id WHERE w.id = ?`,
  ).get(userId) as Record<string, unknown> | undefined;
  return row ? decodeMember(row) : null;
}
