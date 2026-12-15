/**
 * Renderer side of the server event stream.
 *
 * The main process owns the SSE connection (it holds the login cookie) and
 * forwards decoded events over IPC. This module turns that feed into two things
 * the UI consumes:
 *
 *   - a connection state for the title bar, so a dropped stream is visible;
 *   - a coalesced revision counter that polled views re-fetch on, so a task
 *     start, a finished collection or a new alert shows up immediately instead
 *     of on the next 30 s tick.
 *
 * Events are hints: if the stream is down, polling still converges.
 */
import { useEffect, useSyncExternalStore } from 'react';

import { bridge, hasBridge } from './bridge';

/** State of the event stream as reported by the main process. */
export type FeedState = 'connecting' | 'open' | 'offline';

/** One forwarded server event. */
export interface FeedEvent {
  type: string;
  [key: string]: unknown;
}

interface FeedSnapshot {
  state: FeedState;
  revision: number;
}

/** Events that carry no new data and would only cause a useless refetch. */
const SILENT_TYPES = new Set(['ready', 'telemetry']);

let snapshot: FeedSnapshot = { state: 'connecting', revision: 0 };
const listeners = new Set<() => void>();
const eventListeners = new Set<(event: FeedEvent) => void>();
let started = false;
let pendingRevision: NodeJS.Timeout | null = null;

function publish(next: Partial<FeedSnapshot>): void {
  snapshot = { ...snapshot, ...next };
  for (const listener of listeners) listener();
}

/** Coalesces bursts (one event per host in a collection cycle) into one refetch. */
function bumpRevision(): void {
  if (pendingRevision) return;
  pendingRevision = setTimeout(() => {
    pendingRevision = null;
    publish({ revision: snapshot.revision + 1 });
  }, 800);
}

function normaliseState(value: unknown): FeedState | null {
  return value === 'open' || value === 'connecting' || value === 'offline' ? value : null;
}

function ensureStarted(): void {
  if (started || !hasBridge()) return;
  const events = bridge().events;
  if (!events) return;
  started = true;

  events.onState((payload) => {
    const state = normaliseState((payload as { state?: unknown } | null)?.state);
    if (state) publish({ state });
  });
  events.onEvent((payload) => {
    const event = (payload ?? {}) as FeedEvent;
    if (typeof event.type !== 'string') return;
    for (const listener of eventListeners) {
      try {
        listener(event);
      } catch {
        // A broken listener must not break the others.
      }
    }
    if (!SILENT_TYPES.has(event.type)) bumpRevision();
  });

  void events.state?.().then((payload) => {
    const state = normaliseState((payload as { state?: unknown } | null)?.state);
    if (state) publish({ state });
  });
}

function subscribe(listener: () => void): () => void {
  ensureStarted();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): FeedSnapshot {
  return snapshot;
}

/** Current stream state (title bar pill). */
export function useFeedState(): FeedState {
  return useSyncExternalStore(subscribe, () => getSnapshot().state);
}

/** Revision that increments after any meaningful event. */
export function useFeedRevision(): number {
  return useSyncExternalStore(subscribe, () => getSnapshot().revision);
}

/** Subscribes to raw events (used for alert toasts). */
export function onFeedEvent(listener: (event: FeedEvent) => void): () => void {
  ensureStarted();
  eventListeners.add(listener);
  return () => {
    eventListeners.delete(listener);
  };
}

/** Subscribes to raw events from a component for its lifetime. */
export function useFeedEvents(listener: (event: FeedEvent) => void): void {
  useEffect(() => onFeedEvent(listener), [listener]);
}

/** Human label for the connection pill. */
export function feedStateLabel(state: FeedState): string {
  if (state === 'open') return '实时已连接';
  if (state === 'connecting') return '正在连接';
  return '实时断开·轮询中';
}
