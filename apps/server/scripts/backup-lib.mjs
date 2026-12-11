/**
 * Online SQLite backup / restore helpers for standalone deployments.
 *
 * A backup directory contains the database snapshot, the portable secret key
 * (when present), the optional YAML/env configuration and a manifest. The
 * database is copied through SQLite's backup API, so it is safe to run while
 * the server is up and a WAL file is present.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const BACKUP_PREFIX = 'servermonitor-';
const BACKUP_RE = /^servermonitor-\d{8}-\d{6}-\d{3}(?:-\d+)?$/;
const MANIFEST = 'manifest.json';
const DB_FILE = 'servermonitor.db';

/** Resolve the data directory for CLI usage. */
export function resolveDataDir(explicit, env = process.env) {
  return path.resolve(explicit || env.SERVERMONITOR_DATA_DIR || path.join(process.cwd(), 'data'));
}

/** Resolve the live database path. */
export function resolveDbPath(dataDir, explicit) {
  return path.resolve(explicit || path.join(dataDir, DB_FILE));
}

/** UTC timestamp with millisecond precision, sortable by name. */
export function backupTimestamp(date = new Date()) {
  const iso = date.toISOString();
  return `${iso.slice(0, 10).replace(/-/g, '')}-${iso.slice(11, 19).replace(/:/g, '')}-${iso.slice(20, 23)}`;
}

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function copyIfExists(from, to) {
  if (!fs.existsSync(from)) return false;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  return true;
}

function assertDatabase(file) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const result = db.pragma('integrity_check', { simple: true });
    if (result !== 'ok') throw new Error(`integrity_check failed: ${String(result)}`);
    return Number(db.pragma('user_version', { simple: true }));
  } finally {
    db.close();
  }
}

/** Remove old timestamped backups, keeping the newest `keep` directories. */
export function pruneBackups(outDir, keep) {
  if (!Number.isFinite(keep) || keep <= 0) return [];
  const entries = fs
    .readdirSync(outDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && BACKUP_RE.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .reverse();
  const removed = entries.slice(keep);
  for (const name of removed) fs.rmSync(path.join(outDir, name), { recursive: true, force: true });
  return removed;
}

/**
 * Create one backup directory and return its metadata.
 * Throws if the source database is missing or fails integrity checks.
 */
export async function createBackup(options = {}) {
  const dataDir = resolveDataDir(options.dataDir);
  const dbPath = resolveDbPath(dataDir, options.dbPath);
  if (!fs.existsSync(dbPath)) throw new Error(`database not found: ${dbPath}`);
  const outDir = path.resolve(options.outDir || path.join(dataDir, 'backups'));
  const keep = options.keep === undefined ? 7 : Number(options.keep);
  const now = options.now || new Date();
  fs.mkdirSync(outDir, { recursive: true });

  let name = `${BACKUP_PREFIX}${backupTimestamp(now)}`;
  let target = path.join(outDir, name);
  for (let suffix = 1; fs.existsSync(target); suffix += 1) target = path.join(outDir, `${name}-${suffix}`);
  const temp = `${target}.tmp-${process.pid}`;
  fs.mkdirSync(temp, { recursive: true });

  let schemaVersion;
  try {
    const source = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      const result = source.pragma('integrity_check', { simple: true });
      if (result !== 'ok') throw new Error(`source integrity_check failed: ${String(result)}`);
      schemaVersion = Number(source.pragma('user_version', { simple: true }));
      await source.backup(path.join(temp, DB_FILE));
    } finally {
      source.close();
    }

    const files = [DB_FILE];
    const optional = [
      ['secrets.key', 'secrets.key'],
      [path.join('config', 'config.yaml'), path.join('config', 'config.yaml')],
      [path.join('config', '.env'), path.join('config', '.env')],
    ];
    for (const [from, to] of optional) {
      if (copyIfExists(path.join(dataDir, from), path.join(temp, to))) files.push(to);
    }

    const dbFile = path.join(temp, DB_FILE);
    const manifest = {
      format: 1,
      createdAt: now.toISOString(),
      sourceDb: dbPath,
      schemaVersion,
      size: fs.statSync(dbFile).size,
      sha256: sha256(dbFile),
      files,
    };
    fs.writeFileSync(path.join(temp, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temp, target);
    const pruned = pruneBackups(outDir, keep);
    return { dir: target, manifest, pruned };
  } catch (error) {
    fs.rmSync(temp, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Restore one backup directory into the data directory.
 *
 * The server must be stopped. A safety copy of the current database is made
 * under `backups/pre-restore-<timestamp>/` before any file is replaced.
 */
export function restoreBackup(options = {}) {
  const backupDir = path.resolve(options.backupDir || '');
  const dataDir = resolveDataDir(options.dataDir);
  const dbPath = resolveDbPath(dataDir, options.dbPath);
  const now = options.now || new Date();
  if (!fs.existsSync(path.join(backupDir, MANIFEST))) throw new Error(`manifest not found: ${backupDir}`);
  const manifest = JSON.parse(fs.readFileSync(path.join(backupDir, MANIFEST), 'utf8'));
  if (manifest?.format !== 1) throw new Error('unsupported backup manifest format');
  const sourceDb = path.join(backupDir, DB_FILE);
  if (!fs.existsSync(sourceDb)) throw new Error(`backup database not found: ${sourceDb}`);
  if (manifest.sha256 && sha256(sourceDb) !== manifest.sha256) {
    throw new Error('backup database checksum does not match manifest');
  }
  assertDatabase(sourceDb);
  if (fs.existsSync(path.join(dataDir, 'runtime.json')) && options.force !== true) {
    throw new Error('runtime.json exists; stop the server first or pass --force if it is stale');
  }

  fs.mkdirSync(dataDir, { recursive: true });
  let safetyDir = null;
  if (fs.existsSync(dbPath)) {
    safetyDir = path.join(dataDir, 'backups', `pre-restore-${backupTimestamp(now)}`);
    fs.mkdirSync(safetyDir, { recursive: true });
    fs.copyFileSync(dbPath, path.join(safetyDir, DB_FILE));
    for (const suffix of ['-wal', '-shm']) {
      if (fs.existsSync(`${dbPath}${suffix}`)) fs.copyFileSync(`${dbPath}${suffix}`, path.join(safetyDir, `${DB_FILE}${suffix}`));
    }
  }

  const temp = `${dbPath}.restore-${process.pid}`;
  fs.copyFileSync(sourceDb, temp);
  assertDatabase(temp);
  for (const suffix of ['-wal', '-shm']) fs.rmSync(`${dbPath}${suffix}`, { force: true });
  fs.renameSync(temp, dbPath);
  for (const name of ['secrets.key', path.join('config', 'config.yaml'), path.join('config', '.env')]) {
    copyIfExists(path.join(backupDir, name), path.join(dataDir, name));
  }
  return { restoredFrom: backupDir, safetyDir, manifest };
}
