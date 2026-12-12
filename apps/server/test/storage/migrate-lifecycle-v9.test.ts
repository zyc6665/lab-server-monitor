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

describe('account lifecycle schema v9 migration', () => {
  it('adds expiry and disable columns to a v8 database', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'servermonitor-lifecycle-'));
    dirs.push(dir);
    const dbPath = path.join(dir, 'servermonitor.db');
    const db = openDatabase(dbPath);
    initSchema(db);
    db.exec(`
      DROP INDEX IF EXISTS idx_server_account_links_expiry;
      DROP INDEX IF EXISTS idx_web_users_expiry;
      ALTER TABLE web_users DROP COLUMN expires_at;
      ALTER TABLE server_account_links DROP COLUMN expires_at;
      ALTER TABLE server_account_links DROP COLUMN disabled_at;
      ALTER TABLE server_account_links DROP COLUMN disabled_reason;
      ALTER TABLE server_account_links DROP COLUMN disabled_by;
      PRAGMA user_version = 8;
    `);

    const result = await migrateWithBackup(dbPath, db);
    expect(result.backedUp).toBe(true);
    expect(result.userVersion).toBe(13);
    const webColumns = (db.pragma('table_info(web_users)') as Array<{ name: string }>).map((column) => column.name);
    const linkColumns = (db.pragma('table_info(server_account_links)') as Array<{ name: string }>).map((column) => column.name);
    expect(webColumns).toEqual(expect.arrayContaining(['expires_at', 'session_version']));
    expect(linkColumns).toEqual(expect.arrayContaining(['expires_at', 'disabled_at', 'disabled_reason', 'disabled_by']));
    const indexes = (db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%expiry' ORDER BY name",
    ).all() as Array<{ name: string }>).map((row) => row.name);
    expect(indexes).toEqual(['idx_server_account_links_expiry', 'idx_web_users_expiry']);
    db.close();
  });
});
