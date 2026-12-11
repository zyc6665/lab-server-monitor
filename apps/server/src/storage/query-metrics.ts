/**
 * Lightweight, in-process timing for the known-expensive read paths.
 *
 * We deliberately do not wrap every SQLite statement: that would add overhead
 * to every hot query and risk changing better-sqlite3 statement behaviour.
 * Instead the user-history queries (the ones that grow with retained history)
 * call {@link recordQueryMetric} around their `.all()` call. The metrics
 * exporter reads the aggregate; no per-query log line is emitted.
 */
export interface QueryMetric {
  query: string;
  count: number;
  slow_count: number;
  total_ms: number;
  max_ms: number;
  last_ms: number;
}

interface MutableMetric {
  count: number;
  slow_count: number;
  total_ms: number;
  max_ms: number;
  last_ms: number;
}

const DEFAULT_SLOW_MS = 100;
const metrics = new WeakMap<object, Map<string, MutableMetric>>();

/** Record one completed query duration. */
export function recordQueryMetric(
  db: object,
  query: string,
  durationMs: number,
  slowMs = DEFAULT_SLOW_MS,
): void {
  if (!Number.isFinite(durationMs) || durationMs < 0) return;
  let store = metrics.get(db);
  if (!store) {
    store = new Map();
    metrics.set(db, store);
  }
  let entry = store.get(query);
  if (!entry) {
    entry = { count: 0, slow_count: 0, total_ms: 0, max_ms: 0, last_ms: 0 };
    store.set(query, entry);
  }
  const rounded = Math.round(durationMs * 10) / 10;
  entry.count += 1;
  entry.total_ms += rounded;
  entry.last_ms = rounded;
  entry.max_ms = Math.max(entry.max_ms, rounded);
  if (durationMs >= slowMs) entry.slow_count += 1;
}

/** Snapshot of all recorded query metrics (sorted by name). */
export function getQueryMetrics(db: object): QueryMetric[] {
  const store = metrics.get(db);
  if (!store) return [];
  return [...store.entries()]
    .map(([query, entry]) => ({
      query,
      count: entry.count,
      slow_count: entry.slow_count,
      total_ms: Math.round(entry.total_ms * 10) / 10,
      max_ms: entry.max_ms,
      last_ms: entry.last_ms,
    }))
    .sort((a, b) => a.query.localeCompare(b.query));
}

/** Test helper: forget all timings for one database. */
export function resetQueryMetrics(db: object): void {
  metrics.delete(db);
}
