import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';

import { SCHEMA_VERSION, initSchema } from '../src/storage/schema';
import { migrateLegacy } from '../src/storage/migrate';

const ALERT_COLUMNS = [
  'assignee',
  'acknowledged_by',
  'resolved_at',
  'suppressed',
  'suppressed_reason',
  'escalated_at',
  'sla_due_at',
  'note',
];

function legacyDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at TEXT NOT NULL,
      host_name TEXT,
      category TEXT,
      severity TEXT,
      title TEXT,
      message TEXT,
      fingerprint TEXT,
      status TEXT DEFAULT 'active',
      notified_channels TEXT,
      ack_at TEXT
    );
  `);
  db.prepare(
    `INSERT INTO alerts (created_at, host_name, category, severity, title, message, fingerprint, status)
     VALUES ('2026-01-01T00:00:00+00:00', 'h1', 'cpu', 'warning', 't', 'm', 'fp1', 'active')`,
  ).run();
  db.pragma('user_version = 1');
  return db;
}

function columns(db: Database.Database): string[] {
  return (db.prepare('PRAGMA table_info(alerts)').all() as Array<{ name: string }>).map(
    (row) => row.name,
  );
}

describe('alerts schema v2 migration', () => {
  it('adds the workflow columns to a v1 database without losing rows', () => {
    const db = legacyDb();
    migrateLegacy(db);

    expect(columns(db)).toEqual(expect.arrayContaining(ALERT_COLUMNS));
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(SCHEMA_VERSION).toBe(13);
    const row = db.prepare('SELECT * FROM alerts WHERE id = 1').get() as Record<string, unknown>;
    expect(row.fingerprint).toBe('fp1');
    expect(row.status).toBe('active');
    expect(row.suppressed).toBe(0);
    expect(row.assignee).toBeNull();
    db.close();
  });

  it('is idempotent when run twice', () => {
    const db = legacyDb();
    migrateLegacy(db);
    expect(() => migrateLegacy(db)).not.toThrow();
    expect(columns(db).filter((name) => name === 'assignee')).toHaveLength(1);
    db.close();
  });

  it('creates the v2 shape directly on a new database', () => {
    const db = new Database(':memory:');
    initSchema(db);
    expect(columns(db)).toEqual(expect.arrayContaining(ALERT_COLUMNS));
    const indexes = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'alerts'").all() as Array<{
        name: string;
      }>
    ).map((row) => row.name);
    expect(indexes).toEqual(
      expect.arrayContaining(['idx_alerts_assignee_status', 'idx_alerts_sla']),
    );
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    db.close();
  });
});
