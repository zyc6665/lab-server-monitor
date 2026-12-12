import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { openDatabase } from '../../src/storage/db';
import { initSchema } from '../../src/storage/schema';
import { migrateWithBackup } from '../../src/runtime/first-run';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('members schema v7 migration', () => {
  it('adds member columns, tables and backfills existing web users', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'servermonitor-members-'));
    dirs.push(dir);
    const dbPath = path.join(dir, 'servermonitor.db');
    const db = openDatabase(dbPath);
    initSchema(db);
    db.exec(`
      DROP INDEX IF EXISTS idx_web_users_member;
      DROP TABLE member_aliases;
      DROP TABLE server_account_links;
      DROP TABLE members;
      ALTER TABLE web_users DROP COLUMN member_id;
      ALTER TABLE web_users DROP COLUMN scope;
      ALTER TABLE web_users DROP COLUMN must_change_password;
      ALTER TABLE web_users DROP COLUMN last_login_at;
      INSERT INTO web_users (username, password_hash, salt, iterations, role, disabled, created_at)
        VALUES ('alice', 'hash', 'salt', 10, 'admin', 0, '2026-01-01T00:00:00.000000+00:00');
      PRAGMA user_version = 6;
    `);

    const result = await migrateWithBackup(dbPath, db);
    expect(result.backedUp).toBe(true);
    expect(result.userVersion).toBe(13);
    const user = db.prepare('SELECT username, member_id, scope, must_change_password, last_login_at FROM web_users').get() as {
      username: string;
      member_id: number;
      scope: string;
      must_change_password: number;
      last_login_at: string | null;
    };
    expect(user).toMatchObject({ username: 'alice', scope: 'all', must_change_password: 0, last_login_at: null });
    const memberColumns = (db.pragma('table_info(members)') as Array<{ name: string }>).map((column) => column.name);
    expect(memberColumns).toEqual(expect.arrayContaining(['research_group', 'cohort', 'identity']));
    expect(user.member_id).toBeGreaterThan(0);
    expect(db.prepare('SELECT display_name FROM members WHERE id = ?').get(user.member_id)).toEqual({
      display_name: 'alice',
    });
    expect(db.prepare('SELECT kind, value FROM member_aliases WHERE member_id = ?').get(user.member_id)).toEqual({
      kind: 'username',
      value: 'alice',
    });
    db.close();
  });
});
