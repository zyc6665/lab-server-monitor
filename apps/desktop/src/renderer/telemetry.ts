import { useEffect, useState } from 'react';
import { bridge, hasBridge } from './bridge';
import { onFeedEvent, useFeedState } from './events';

export interface LiveGpu {
  uuid: string;
  index: number;
  name: string;
  util: number | null;
  temperature: number | null;
  used_mb: number | null;
  total_mb: number | null;
  power_w?: number | null;
  power_limit_w?: number | null;
  clock_mhz?: number | null;
  bandwidth_pct?: number | null;
  ecc_uncorrected?: number | null;
  throttle_mask?: number | null;
  pcie_gen?: number | null;
  pcie_width?: number | null;
  busy?: boolean;
  /** Full-card process count from the collector, before visibility filtering. */
  jobs_total?: number | null;
}

/** How a GPU job was identified: host process, inside a Docker container, or unknown. */
export type ContainerState = 'host' | 'docker' | 'unresolved' | 'unsupported';

/** Ownership source resolved by the server for a live job. */
export type OwnerSource = 'account' | 'container' | 'shared' | 'unclaimed' | 'conflict' | 'unknown';

/** Who the server attributes a GPU process to. */
export interface LiveJobOwner {
  source: OwnerSource;
  display_name?: string;
  account?: string;
}

export interface LiveJob {
  uuid: string;
  pid: number;
  user: string;
  used_mb: number | null;
  runtime_s?: number | null;
  peak_mb?: number | null;
  /** Short process name only; the full command line is never collected. */
  process_name?: string | null;
  container_state?: ContainerState;
  /** First 12 hex characters of the Docker container id, shown to admins only. */
  container_ref?: string | null;
  container_name?: string | null;
  owner?: LiveJobOwner | null;
}

export interface LiveSample {
  host: string;
  seq: number;
  stream: string;
  sampled_at: number;
  received_at: number;
  interval_ms: number;
  cpu: number | null;
  memory: number | null;
  quality: 'ok' | 'partial' | 'error';
  source: string;
  gpus: LiveGpu[];
  jobs?: LiveJob[];
  jobs_sampled_at?: number;
  jobs_quality?: 'ok' | 'error' | 'stale' | 'unsupported';
}

type Series = Record<string, LiveSample[]>;

export function isFresh(point: LiveSample | undefined, now: number): boolean {
  return !!point && point.quality !== 'error' && now - point.received_at <= point.interval_ms * 3;
}

export function mergeSamples(current: Series, incoming: LiveSample[]): Series {
  const next: Series = Object.assign(Object.create(null), current);
  const groups = new Map<string, LiveSample[]>();
  for (const point of incoming) {
    if (!point || typeof point.host !== 'string' || !Array.isArray(point.gpus) || !Number.isFinite(point.received_at)) continue;
    const group = groups.get(point.host) ?? [];
    group.push(point);
    groups.set(point.host, group);
  }
  for (const [host, additions] of groups) {
    const existing = next[host] ?? [];
    const last = existing.at(-1);
    const newest = additions[additions.length - 1];
    if (last && last.stream !== newest.stream && last.received_at > newest.received_at) continue;
    let points: LiveSample[];
    if (!last || last.stream !== newest.stream) points = additions;
    else if (additions.length === 1 && newest.seq > last.seq) points = [...existing, newest];
    else {
      const bySequence = new Map([...existing, ...additions].map(point => [point.seq, point]));
      points = [...bySequence.values()].sort((left, right) => left.seq - right.seq);
    }
    const cutoff = points[points.length - 1].received_at - 600_000;
    next[host] = points.slice(-600).filter(point => point.received_at > cutoff).map((point, index, series) =>
      point.jobs && index < series.length - 1 ? { ...point, jobs: undefined } : point);
  }
  return next;
}

export function useTelemetry(scope: 'all' | 'self' = 'all', host?: string | null): { series: Series; now: number } {
  const state = useFeedState();
  const [series, setSeries] = useState<Series>({});
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!hasBridge()) return;
    let active = true;
    let fetching = false;
    let offset = 0;
    const path = scope === 'self' ? '/api/my/telemetry' : '/api/telemetry';
    const snapshot = async () => {
      if (fetching) return;
      fetching = true;
      try {
        const response = await bridge().api.request(path + (host ? `?host=${encodeURIComponent(host)}` : ''));
        if (!active) return;
        if (response.status === 401 || response.status === 403) setSeries({});
        const data = response.json as { samples: LiveSample[]; now: number } | null;
        if (response.status !== 200 || !Array.isArray(data?.samples)) return;
        offset = data.now - Date.now();
        setNow(data.now);
        setSeries(current => {
          const merged = mergeSamples(current, data.samples);
          const visible = new Set(data.samples.map(point => point.host));
          for (const name of Object.keys(merged)) {
            if (!visible.has(name) && (merged[name].at(-1)?.received_at ?? 0) <= data.now) delete merged[name];
          }
          return merged;
        });
      } catch {
        return;
      } finally {
        fetching = false;
      }
    };
    const unsubscribe = onFeedEvent(event => {
      if (event.type !== 'telemetry' || !event.sample) return;
      const point = event.sample as LiveSample;
      if (typeof event.now === 'number') {
        offset = event.now - Date.now();
        setNow(event.now);
      }
      setSeries(current => mergeSamples(current, [point]));
    });
    void snapshot();
    const fallback = setInterval(snapshot, state === 'open' ? 60_000 : 5000);
    let lastTick = Date.now();
    const resume = () => {
      if (document.hidden) return;
      lastTick = Date.now();
      setNow(lastTick + offset);
      void snapshot();
    };
    document.addEventListener('visibilitychange', resume);
    const timer = setInterval(() => {
      // A workstation may sleep with the wall still visible. Age cached samples
      // immediately and refresh without waiting for the next minute's snapshot.
      const tick = Date.now();
      if (tick - lastTick > 5000 && !document.hidden) void snapshot();
      lastTick = tick;
      const currentTime = tick + offset;
      setNow(currentTime);
      setSeries(current => {
        const cutoff = currentTime - 600_000;
        if (!Object.values(current).some(points => points[0]?.received_at <= cutoff)) return current;
        const next: Series = Object.create(null);
        for (const [name, points] of Object.entries(current)) {
          const retained = points.filter(point => point.received_at > cutoff);
          if (retained.length) next[name] = retained;
        }
        return next;
      });
    }, 1000);
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', resume);
      clearInterval(timer);
      clearInterval(fallback);
      unsubscribe();
    };
  }, [scope, host, state]);
  return { series, now };
}
