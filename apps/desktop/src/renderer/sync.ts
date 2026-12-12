/**
 * Tracks how fresh the data on screen is.
 *
 * Every request through the bridge reports success or failure here, so the
 * shell can tell the operator "this table is the last snapshot from 21:04, the
 * server has not answered since" instead of silently showing stale numbers.
 */
import { useSyncExternalStore } from 'react';

export interface SyncState {
  /** Wall-clock time of the last successful response, or null before the first one. */
  lastOkAt: number | null;
  /** True while the most recent request failed. */
  failing: boolean;
}

let state: SyncState = { lastOkAt: null, failing: false };
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

/** Records the outcome of one request; no-ops when nothing visible changed. */
export function noteSync(ok: boolean): void {
  const next: SyncState = ok
    ? { lastOkAt: Date.now(), failing: false }
    : { lastOkAt: state.lastOkAt, failing: true };
  if (next.lastOkAt === state.lastOkAt && next.failing === state.failing) return;
  state = next;
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function snapshot(): SyncState {
  return state;
}

export function useSyncState(): SyncState {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** Resets the store; used by tests. */
export function resetSyncState(): void {
  state = { lastOkAt: null, failing: false };
  emit();
}

/** `21:04:32` for a timestamp, or `—` before the first success. */
export function lastSyncLabel(value: number | null): string {
  if (value === null) return '—';
  return new Date(value).toLocaleTimeString('zh-CN', { hour12: false });
}
