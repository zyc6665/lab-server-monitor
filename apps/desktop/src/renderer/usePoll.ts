/** A poll-with-refresh hook shared by every home screen. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { REFRESH_MS, errorMessage, fetchJson } from './bridge';
import { useFeedRevision } from './events';
import { noteSync } from './sync';

export interface PolledState<T> {
  data: T | null;
  error: string | null;
  loading: boolean;
  reload: () => void;
}

/**
 * Loads `path` immediately, then every `intervalMs`.
 *
 * A failed refresh keeps the last good payload on screen so the operator still
 * sees the previous snapshot while the banner explains the outage. The server
 * event stream bumps a revision that triggers an early refresh, so alerts and
 * task results appear without waiting for the next tick.
 */
export function usePolled<T>(path: string, intervalMs = REFRESH_MS, enabled = true): PolledState<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  const alive = useRef(true);
  const revision = useFeedRevision();

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    if (!enabled) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    async function load(): Promise<void> {
      try {
        const payload = await fetchJson<T>(path);
        if (cancelled || !alive.current) return;
        setData(payload);
        setError(null);
        noteSync(true);
      } catch (cause) {
        if (cancelled || !alive.current) return;
        setError(cause instanceof Error ? cause.message : errorMessage(cause) ?? '请求失败');
        noteSync(false);
      } finally {
        if (!cancelled && alive.current) setLoading(false);
      }
    }
    void load();
    const timer = setInterval(() => void load(), intervalMs);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [path, intervalMs, tick, revision, enabled]);

  const reload = useCallback(() => setTick((value) => value + 1), []);
  return { data, error, loading, reload };
}
