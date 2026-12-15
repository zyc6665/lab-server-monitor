/** Hardware/software inventory snapshots and drift diffing. */
type SqliteDatabase = import('better-sqlite3').Database;

export interface InventoryItem {
  kind: string;
  name: string;
  version: string | null;
  detail: string | null;
}

export interface InventoryBatch {
  collected_at: string;
  items: InventoryItem[];
}

export interface InventoryChange {
  kind: string;
  name: string;
  change: 'added' | 'removed' | 'changed';
  from: string | null;
  to: string | null;
}

const KEEP_BATCHES = 30;

export function saveInventory(
  db: SqliteDatabase,
  hostName: string,
  items: readonly InventoryItem[],
  opts: { now?: Date | string } = {},
): string {
  const at = typeof opts.now === 'string' ? opts.now : (opts.now ?? new Date()).toISOString();
  const insert = db.prepare(
    'INSERT INTO inventory_snapshot (host_name, collected_at, kind, name, version, detail) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const run = db.transaction(() => {
    for (const item of items) {
      insert.run(hostName, at, item.kind, item.name, item.version, item.detail);
    }
    // Drop batches beyond the retention window, keeping the newest 30.
    const batches = db
      .prepare('SELECT DISTINCT collected_at FROM inventory_snapshot WHERE host_name = ? ORDER BY collected_at DESC')
      .all(hostName) as Array<{ collected_at: string }>;
    for (const batch of batches.slice(KEEP_BATCHES)) {
      db.prepare('DELETE FROM inventory_snapshot WHERE host_name = ? AND collected_at = ?').run(
        hostName,
        batch.collected_at,
      );
    }
  });
  run();
  return at;
}

function rowsToItems(rows: Array<Record<string, unknown>>): InventoryItem[] {
  return rows.map((row) => ({
    kind: String(row.kind),
    name: String(row.name),
    version: row.version === null ? null : String(row.version),
    detail: row.detail === null ? null : String(row.detail),
  }));
}

export function getInventoryBatches(db: SqliteDatabase, hostName: string, limit = 2): InventoryBatch[] {
  const batches = db
    .prepare(
      'SELECT DISTINCT collected_at FROM inventory_snapshot WHERE host_name = ? ORDER BY collected_at DESC LIMIT ?',
    )
    .all(hostName, Math.max(1, limit)) as Array<{ collected_at: string }>;
  return batches.map((batch) => ({
    collected_at: batch.collected_at,
    items: rowsToItems(
      db
        .prepare('SELECT kind, name, version, detail FROM inventory_snapshot WHERE host_name = ? AND collected_at = ? ORDER BY kind, name')
        .all(hostName, batch.collected_at) as Array<Record<string, unknown>>,
    ),
  }));
}

export function getLatestInventory(db: SqliteDatabase, hostName: string): InventoryBatch | null {
  return getInventoryBatches(db, hostName, 1)[0] ?? null;
}

export function getLatestGpuInventoryByHost(db: SqliteDatabase, hosts: readonly string[]): Map<string, InventoryBatch> {
  const inventory = new Map<string, InventoryBatch>();
  if (!hosts.length) return inventory;
  const rows = db.prepare(`
    SELECT host_name, collected_at, kind, name, version, detail FROM inventory_snapshot
    JOIN (
      SELECT host_name, MAX(collected_at) AS collected_at FROM inventory_snapshot
      WHERE host_name IN (SELECT value FROM json_each(?)) GROUP BY host_name
    ) USING (host_name, collected_at)
    WHERE kind = 'gpu' ORDER BY host_name, name
  `).all(JSON.stringify(hosts)) as Array<InventoryItem & { host_name: string; collected_at: string }>;
  for (const { host_name, collected_at, ...item } of rows) {
    const batch = inventory.get(host_name);
    if (batch) batch.items.push(item);
    else inventory.set(host_name, { collected_at, items: [item] });
  }
  return inventory;
}

function keyOf(item: InventoryItem): string {
  return `${item.kind}\u0000${item.name}`;
}

/** Compares two snapshots by `(kind,name)`; detail-only edits count as changes. */
export function diffInventory(previous: readonly InventoryItem[], current: readonly InventoryItem[]): InventoryChange[] {
  const before = new Map(previous.map((item) => [keyOf(item), item]));
  const after = new Map(current.map((item) => [keyOf(item), item]));
  const changes: InventoryChange[] = [];
  for (const [key, item] of after) {
    const old = before.get(key);
    if (!old) {
      changes.push({ kind: item.kind, name: item.name, change: 'added', from: null, to: item.version });
    } else if (old.version !== item.version || old.detail !== item.detail) {
      changes.push({ kind: item.kind, name: item.name, change: 'changed', from: old.version, to: item.version });
    }
  }
  for (const [key, item] of before) {
    if (!after.has(key)) {
      changes.push({ kind: item.kind, name: item.name, change: 'removed', from: item.version, to: null });
    }
  }
  return changes;
}

export interface HostInventoryView {
  host_name: string;
  collected_at: string | null;
  items: InventoryItem[];
  changes: InventoryChange[];
}

/** Latest snapshot and drift for every host that has one. */
export function getFleetInventory(db: SqliteDatabase): HostInventoryView[] {
  const hosts = db
    .prepare('SELECT DISTINCT host_name FROM inventory_snapshot ORDER BY host_name')
    .all() as Array<{ host_name: string }>;
  return hosts.map(({ host_name }) => {
    const batches = getInventoryBatches(db, host_name, 2);
    const latest = batches[0];
    return {
      host_name,
      collected_at: latest?.collected_at ?? null,
      items: latest?.items ?? [],
      changes: latest && batches[1] ? diffInventory(batches[1].items, latest.items) : [],
    };
  });
}
