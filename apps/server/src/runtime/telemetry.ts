import { randomUUID } from 'node:crypto';
import { parseContainerSnapshot, type ContainerSnapshot } from './container-catalog';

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
  /** Full-card process count observed by the probe, before any visibility trim. */
  jobs_total?: number;
}

/** How the probe identified the process: bare host, inside Docker, or unknown. */
export type ContainerState = 'host' | 'docker' | 'unresolved' | 'unsupported';

/** Ownership source resolved by the server. */
export type OwnerSource = 'account' | 'container' | 'shared' | 'unclaimed' | 'conflict' | 'unknown';

/** Attribution of one live job to a laboratory member (server-internal). */
export interface LiveJobOwner {
  source: OwnerSource;
  member_id?: number;
  link_id?: number;
  binding_id?: number;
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
  /**
   * Stable process identity (`instance:boot:pid:start_ticks`). Present only when
   * the probe reports the boot id and start clock tick; used to distinguish a
   * reused PID from the original process. Internal — never sent to clients.
   */
  process_key?: string;
  /** Short process name only; the full command line is never collected. */
  process_name?: string | null;
  /** Full container id. Internal — clients receive `container_ref` instead. */
  container_id?: string;
  container_name?: string | null;
  container_state?: ContainerState;
  /** First 12 hex characters of the container id; populated during projection. */
  container_ref?: string | null;
  /** Attribution; populated during projection, never stored in the window. */
  owner?: LiveJobOwner | null;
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
  instance?: string;
  boot_id?: string;
  /** Low-frequency container list; consumed by the catalog, not stored here. */
  containers?: ContainerSnapshot;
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

const CONTAINER_ID_RE = /^[0-9a-f]{64}$/;
const CONTAINER_STATES: readonly ContainerState[] = ['host', 'docker', 'unresolved', 'unsupported'];

function containerId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().toLowerCase();
  return CONTAINER_ID_RE.test(trimmed) ? trimmed : undefined;
}

function containerState(value: unknown): ContainerState | undefined {
  return CONTAINER_STATES.includes(value as ContainerState) ? value as ContainerState : undefined;
}

function optionalLabel(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return value === null ? null : undefined;
  return typeof value === 'string' ? value.slice(0, 128) : undefined;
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
  const instance = typeof raw.instance === 'string' ? raw.instance.slice(0, 128) : undefined;
  const bootId = typeof raw.boot_id === 'string' ? raw.boot_id.slice(0, 128) : undefined;
  const jobs: LiveJob[] | undefined = Array.isArray(raw.jobs)
    ? raw.jobs.slice(0, 1024).flatMap((job: Record<string, unknown>) => {
      const uuid = label(job.uuid);
      const user = label(job.user);
      if (!user || !Number.isSafeInteger(job.pid) || !gpus.some(card => card.uuid === uuid)) return [];
      const pid = Number(job.pid);
      const startTicks = reading(job.start_ticks, Number.MAX_SAFE_INTEGER);
      // The process key only exists when the probe reports both the boot id and
      // the process start clock tick — required to detect PID reuse safely.
      const process_key = instance && bootId && startTicks !== null
        ? `${instance}:${bootId}:${pid}:${Math.trunc(startTicks)}` : undefined;
      const entry: LiveJob = {
        uuid, user, pid, used_mb: reading(job.used_mb), runtime_s: reading(job.runtime_s, 1e9),
        process_name: optionalLabel(job.process_name),
        container_id: containerId(job.container_id),
        container_name: optionalLabel(job.container_name),
        container_state: containerState(job.container_state),
      };
      if (process_key) entry.process_key = process_key;
      return [entry];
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
    instance, boot_id: bootId,
    containers: parseContainerSnapshot(raw.containers),
  };
}

type ProjectMode = 'admin' | 'member';

/** Drop server-internal owner ids; keep only what a client may display. */
function sanitizeOwner(owner: LiveJobOwner | null | undefined): LiveJobOwner | null | undefined {
  if (owner === undefined) return undefined;
  if (owner === null) return null;
  const clean: LiveJobOwner = { source: owner.source };
  if (owner.display_name) clean.display_name = owner.display_name;
  if (owner.account) clean.account = owner.account;
  return clean;
}

/**
 * Build a client-safe sample from a stored one. Fields are whitelisted — never
 * spread the stored sample — so machine instance, boot id, container catalog,
 * process keys and full container ids can never leak through a new field.
 */
function sanitizeSample(point: LiveSample): LiveSample {
  return {
    host: point.host, stream: point.stream, seq: point.seq,
    sampled_at: point.sampled_at, received_at: point.received_at, interval_ms: point.interval_ms,
    cpu: point.cpu, memory: point.memory, quality: point.quality, source: point.source,
    gpus: point.gpus.map(gpu => ({ ...gpu })),
    jobs_sampled_at: point.jobs_sampled_at, jobs_quality: point.jobs_quality,
  };
}

/**
 * Project one job for a client. Admins additionally receive the 12-char
 * container reference; members see only their own (already verified) jobs.
 */
function projectJob(job: LiveJob, mode: ProjectMode, owner: LiveJobOwner | null | undefined): LiveJob {
  const out: LiveJob = {
    uuid: job.uuid, pid: job.pid, user: job.user, used_mb: job.used_mb,
    runtime_s: job.runtime_s, peak_mb: job.peak_mb,
    process_name: job.process_name, container_name: job.container_name,
    container_state: job.container_state,
  };
  if (mode === 'admin' && job.container_id) out.container_ref = job.container_id.slice(0, 12);
  const clean = sanitizeOwner(owner);
  if (clean !== undefined) out.owner = clean;
  return out;
}

/** Viewer authorization applied to a live sample. */
export interface SampleAccess {
  /** `admin` sees everything; `observer` sees only counts; `member` sees own jobs. */
  role: 'admin' | 'observer' | 'member';
  /** Member only: linked server accounts per host. */
  accounts?: Map<string, Set<string>>;
  /** Member only: laboratory member id used to match container bindings. */
  memberId?: number;
  /** Resolver returning the attribution for one job (server-internal fields allowed). */
  owner?: (host: string, job: LiveJob, instance?: string) => LiveJobOwner | undefined;
}

/**
 * True when a job belongs to the current member on the current host.
 *
 * Container jobs are only personal when the owner resolution itself says
 * `container` for this member **and** the binding's account is one of the
 * member's linked accounts on this host. Native host jobs are only personal when
 * the resolution says `account` for this member and names the same non-root
 * process account. A missing container id with a `docker` / `unresolved` /
 * `unsupported` cgroup is never treated as native — it may be someone else's
 * container we cannot name. `allowed` alone never grants access; the resolved
 * owner (which filters disabled/expired/vanished links) must confirm it.
 */
function memberOwnsJob(
  job: LiveJob,
  allowed: ReadonlySet<string>,
  memberId: number,
  owner: LiveJobOwner | undefined,
): boolean {
  if (job.container_id) {
    if (!owner || owner.source !== 'container' || owner.member_id !== memberId) return false;
    if (!owner.account || !allowed.has(owner.account)) return false;
    return true;
  }
  if (
    job.container_state === 'docker'
    || job.container_state === 'unresolved'
    || job.container_state === 'unsupported'
  ) {
    return false;
  }
  if (!job.user || job.user === 'root') return false;
  if (
    !owner
    || owner.source !== 'account'
    || owner.member_id !== memberId
    || owner.account !== job.user
  ) {
    return false;
  }
  return allowed.has(job.user);
}

/**
 * Authorization projection shared by the snapshot endpoint and the SSE stream.
 *
 * - Admins receive full process detail plus the server-generated container
 *   reference; a per-job owner is attached when a resolver is available.
 * - Observers receive only aggregate card facts (`jobs_total`, `busy`) with the
 *   job list removed — never another member's process identity.
 * - Members receive only jobs verified as theirs (container binding or linked
 *   account) on hosts they are allowed to see; job-less/stale readings keep
 *   their `jobs_quality` so the UI can explain the gap.
 */
export function projectSample(point: LiveSample, access: SampleAccess): LiveSample | null {
  const sample = sanitizeSample(point);
  if (access.role === 'observer') return sample;
  const ownerOf = (job: LiveJob): LiveJobOwner | undefined => access.owner?.(point.host, job, point.instance);
  // Only a fresh, successful observation may carry job detail. A stale/errored
  // reading still holds the last successful jobs (for continuity in the window),
  // but exposing them would show processes from before a revoke/transfer — so
  // they are masked here, not attributed.
  const jobsFresh = point.jobs_quality === 'ok' || point.jobs_quality === undefined;
  if (access.role === 'admin') {
    if (jobsFresh && point.jobs) {
      sample.jobs = point.jobs.map(job => projectJob(job, 'admin', ownerOf(job) ?? null));
    }
    return sample;
  }
  const allowed = access.accounts?.get(point.host);
  const memberId = access.memberId;
  if (!allowed || allowed.size === 0 || memberId === undefined) return null;
  if (jobsFresh && point.jobs) {
    sample.jobs = point.jobs.flatMap(job => {
      const owner = ownerOf(job);
      return memberOwnsJob(job, allowed, memberId, owner) ? [projectJob(job, 'member', owner ?? null)] : [];
    });
  }
  return sample;
}

/**
 * Backward-compatible member filter used by earlier callers: `undefined`
 * accounts means "unscoped/admin". New code should use {@link projectSample}.
 */
export function visibleSample(point: LiveSample, accounts?: Map<string, Set<string>>): LiveSample | null {
  if (!accounts) return sanitizeSample(point);
  const allowed = accounts.get(point.host);
  if (!allowed?.size) return null;
  const sample = sanitizeSample(point);
  if (point.jobs) {
    sample.jobs = point.jobs.filter(job => allowed.has(job.user)).map(job => projectJob(job, 'member', null));
  }
  return sample;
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
      const jobKey = (job: LiveJob): string => job.process_key
        ? `${job.process_key}/${job.uuid}` : `${job.uuid}/${job.pid}/${job.user}`;
      const prior = new Map(previous?.jobs?.map(job => [jobKey(job), job]));
      point.jobs = point.jobs.map(job => {
        const last = prior.get(jobKey(job));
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
    if (point.jobs) {
      const counts = new Map<string, number>();
      for (const job of point.jobs) counts.set(job.uuid, (counts.get(job.uuid) ?? 0) + 1);
      point.gpus = point.gpus.map(card => {
        const count = counts.get(card.uuid) ?? 0;
        const next: LiveGpu = { ...card, jobs_total: count };
        if (point.jobs_quality === 'ok') next.busy = count > 0;
        return next;
      });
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
