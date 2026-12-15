import { randomUUID } from 'node:crypto';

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
}

export interface LiveJob {
  uuid: string;
  pid: number;
  user: string;
  used_mb: number | null;
  runtime_s?: number | null;
  peak_mb?: number | null;
}

export interface LiveFrame {
  sampled_at: number;
  interval_ms: number;
  cpu: number | null;
  memory: number | null;
  source: 'nvml' | 'nvidia-smi' | 'proc';
  quality: 'ok' | 'partial' | 'error';
  gpus: LiveGpu[];
  jobs?: LiveJob[];
  jobs_quality?: 'ok' | 'error' | 'unsupported' | 'stale';
  jobs_sampled_at?: number;
  probe_cpu?: number | null;
  probe_peak_kib?: number | null;
}

export interface LiveSample extends LiveFrame {
  host: string;
  stream: string;
  seq: number;
  received_at: number;
}

function reading(value: unknown, max = 10_000_000): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max ? value : null;
}

function label(value: unknown): string {
  return typeof value === 'string' ? value.slice(0, 128) : '';
}

export function parseFrame(line: string): LiveFrame {
  const raw = JSON.parse(line);
  if (!Number.isSafeInteger(raw?.sampled_at) || !Array.isArray(raw.gpus) || raw.gpus.length > 128) {
    throw new Error('Invalid telemetry frame');
  }
  const gpus: LiveGpu[] = raw.gpus.map((card: Record<string, unknown>) => {
    const uuid = label(card.uuid);
    if (!uuid || !Number.isInteger(card.index)) throw new Error('Invalid GPU identity');
    return {
      uuid, index: Number(card.index), name: label(card.name), util: reading(card.util, 100),
      temperature: reading(card.temperature, 200), used_mb: reading(card.used_mb), total_mb: reading(card.total_mb),
      power_w: reading(card.power_w, 10000), power_limit_w: reading(card.power_limit_w, 10000),
      clock_mhz: reading(card.clock_mhz, 20000), bandwidth_pct: reading(card.bandwidth_pct, 100),
      ecc_uncorrected: reading(card.ecc_uncorrected, Number.MAX_SAFE_INTEGER),
      throttle_mask: reading(card.throttle_mask, Number.MAX_SAFE_INTEGER),
      pcie_gen: reading(card.pcie_gen, 16), pcie_width: reading(card.pcie_width, 64),
    };
  });
  const jobs: LiveJob[] | undefined = Array.isArray(raw.jobs)
    ? raw.jobs.slice(0, 1024).flatMap((job: Record<string, unknown>) => {
      const uuid = label(job.uuid);
      const user = label(job.user);
      if (!user || !Number.isSafeInteger(job.pid) || !gpus.some(card => card.uuid === uuid)) return [];
      return [{ uuid, user, pid: Number(job.pid), used_mb: reading(job.used_mb), runtime_s: reading(job.runtime_s, 1e9) }];
    }) : undefined;
  const jobState = raw.jobs_quality === 'error' || raw.jobs_quality === 'unsupported' ? raw.jobs_quality
    : jobs ? jobs.length === raw.jobs.length ? 'ok' : 'error' : undefined;
  const cpu = reading(raw.cpu, 100);
  const memory = reading(raw.memory, 100);
  const partial = raw.partial || cpu === null || memory === null || gpus.some(card =>
    card.util === null || card.temperature === null || card.total_mb === null || card.used_mb === null);
  return {
    sampled_at: raw.sampled_at, interval_ms: raw.interval_ms === 5000 ? 5000 : 1000,
    source: raw.source === 'nvml' || raw.source === 'nvidia-smi' ? raw.source : 'proc',
    cpu, memory, gpus, jobs: jobState === 'ok' ? jobs : undefined, quality: partial ? 'partial' : 'ok',
    jobs_quality: jobState, jobs_sampled_at: jobState === 'ok' ? reading(raw.jobs_sampled_at, raw.sampled_at + 1000) ?? raw.sampled_at : undefined,
    probe_cpu: reading(raw.probe_cpu, 10000), probe_peak_kib: reading(raw.probe_peak_kib),
  };
}

export function visibleSample(point: LiveSample, accounts?: Map<string, Set<string>>): LiveSample | null {
  if (!accounts) return point;
  const allowed = accounts.get(point.host);
  if (!allowed?.size) return null;
  return { ...point, jobs: point.jobs?.filter(job => allowed.has(job.user)) };
}

const CAPACITY = 600;
const KEEP_MS = 600_000;

class Series {
  readonly stream = randomUUID();
  private readonly points = new Array<LiveSample | undefined>(CAPACITY);
  private count = 0;
  private sequence = 0;

  last(): LiveSample | undefined {
    return this.count ? this.points[(this.sequence - 1) % CAPACITY] : undefined;
  }

  prune(now: number): void {
    while (this.count) {
      const index = (this.sequence - this.count) % CAPACITY;
      if (this.points[index]!.received_at > now - KEEP_MS) break;
      this.points[index] = undefined;
      this.count--;
    }
  }

  append(host: string, frame: LiveFrame, now: number): LiveSample {
    this.prune(now);
    const previous = this.last();
    const point = { ...frame, host, stream: this.stream, seq: ++this.sequence, received_at: now };
    if (point.jobs) {
      const prior = new Map(previous?.jobs?.map(job => [`${job.uuid}/${job.pid}/${job.user}`, job]));
      point.jobs = point.jobs.map(job => {
        const last = prior.get(`${job.uuid}/${job.pid}/${job.user}`);
        const peak = last && (last.runtime_s ?? 0) <= (job.runtime_s ?? 0) ? last.peak_mb : null;
        return { ...job, peak_mb: peak == null ? job.used_mb : Math.max(peak, job.used_mb ?? 0) };
      });
      point.jobs_sampled_at ??= point.sampled_at;
      point.jobs_quality ??= 'ok';
    } else if (previous) {
      point.jobs_quality ??= previous.jobs_quality;
      point.jobs_sampled_at = previous.jobs_sampled_at;
      point.jobs = previous.jobs;
    }
    if (previous?.jobs) this.points[(previous.seq - 1) % CAPACITY] = { ...previous, jobs: undefined };
    const age = point.sampled_at - (point.jobs_sampled_at ?? point.sampled_at);
    if (point.jobs_quality === 'ok' && (age > 30_000 || age < -1000)) point.jobs_quality = 'stale';
    if (age >= KEEP_MS) delete point.jobs;
    if (point.jobs_quality === 'ok' && point.jobs) {
      const busy = new Set(point.jobs.map(job => job.uuid));
      point.gpus = point.gpus.map(card => ({ ...card, busy: busy.has(card.uuid) }));
    }
    this.points[(this.sequence - 1) % CAPACITY] = point;
    this.count = Math.min(this.count + 1, CAPACITY);
    return point;
  }

  history(now: number): LiveSample[] {
    this.prune(now);
    return Array.from({ length: this.count }, (_, index) => this.points[(this.sequence - this.count + index) % CAPACITY]!);
  }
}

export class LiveWindow {
  private readonly series = new Map<string, Series>();

  append(host: string, frame: LiveFrame, now = Date.now()): LiveSample {
    const series = this.series.get(host) ?? new Series();
    this.series.set(host, series);
    return series.append(host, frame, now);
  }

  latest(now = Date.now()): LiveSample[] {
    const latest: LiveSample[] = [];
    for (const series of this.series.values()) {
      series.prune(now);
      const point = series.last();
      if (point) latest.push(point);
    }
    return latest;
  }

  history(host: string, now = Date.now()): LiveSample[] {
    return this.series.get(host)?.history(now) ?? [];
  }

  remove(host: string): void {
    this.series.delete(host);
  }
}
