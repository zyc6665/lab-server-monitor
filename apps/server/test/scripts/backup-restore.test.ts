import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

const roots: string[] = [];

function tempDataDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'servermonitor-backup-'));
  roots.push(dir);
  return dir;
}

function run(script: string, args: string[]) {
  return spawnSync(process.execPath, [path.join(process.cwd(), 'scripts', script), ...args], {
    encoding: 'utf8',
    timeout: 30_000,
  });
}

afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('backup / restore scripts', () => {
  it('backs up an online database and restores it with a safety copy', () => {
    const dataDir = tempDataDir();
    const dbPath = path.join(dataDir, 'servermonitor.db');
    const db = new Database(dbPath);
    db.pragma('journal_mode = WAL');
    db.exec('CREATE TABLE sample (value TEXT NOT NULL)');
    db.prepare('INSERT INTO sample VALUES (?)').run('before');
    db.pragma('user_version = 7');
    db.close();

    const backup = run('backup.mjs', ['--data-dir', dataDir, '--keep', '2']);
    expect(backup.status, backup.stderr).toBe(0);
    const backupsDir = path.join(dataDir, 'backups');
    const names = fs.readdirSync(backupsDir).sort();
    expect(names).toHaveLength(1);
    const backupDir = path.join(backupsDir, names[0]!);
    const manifest = JSON.parse(fs.readFileSync(path.join(backupDir, 'manifest.json'), 'utf8'));
    expect(manifest.schemaVersion).toBe(7);
    expect(manifest.files).toContain('servermonitor.db');

    const live = new Database(dbPath);
    live.prepare('UPDATE sample SET value = ?').run('after');
    live.close();

    const restore = run('restore.mjs', ['--backup', backupDir, '--data-dir', dataDir]);
    expect(restore.status, restore.stderr).toBe(0);
    const restored = new Database(dbPath, { readonly: true });
    try {
      expect((restored.prepare('SELECT value FROM sample').get() as { value: string }).value).toBe('before');
    } finally {
      restored.close();
    }
    expect(fs.readdirSync(path.join(dataDir, 'backups')).some((name) => name.startsWith('pre-restore-'))).toBe(true);
  });

  it('refuses to restore while runtime.json exists', () => {
    const dataDir = tempDataDir();
    const dbPath = path.join(dataDir, 'servermonitor.db');
    const db = new Database(dbPath);
    db.exec('CREATE TABLE sample (value TEXT)');
    db.close();
    const backup = run('backup.mjs', ['--data-dir', dataDir]);
    expect(backup.status).toBe(0);
    const backupDir = path.join(dataDir, 'backups', fs.readdirSync(path.join(dataDir, 'backups'))[0]!);
    fs.writeFileSync(path.join(dataDir, 'runtime.json'), '{}');
    const restore = run('restore.mjs', ['--backup', backupDir, '--data-dir', dataDir]);
    expect(restore.status).toBe(1);
    expect(restore.stderr).toContain('runtime.json');
  });
});
