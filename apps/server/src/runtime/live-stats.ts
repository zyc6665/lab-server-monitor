import type { LiveJob, LiveSample, LiveWindow } from './telemetry';
import { ReservationMeter } from '../storage/reservation-usage';
import { resolveJobOwner, type OwnershipIndex } from './job-owner';

type Database = import('better-sqlite3').Database;
const HOUR = 3600000;
const DAY = 24 * HOUR;

function bucket(hour: number, host: string) {
  return { hour, host, samples: 0, valid: 0, expected: 0, reconnects: 0, lag_sum: 0, covered_ms: 0,
    cpu_sum: 0, cpu_count: 0, gpu_sum: 0, gpu_count: 0, power_sum: 0, power_count: 0, max_temp: null as number | null };
}

interface JobRecord {
  host: string; account: string; uuid: string; pid: number; first_seen: number; last_seen: number;
  peak_mb: number | null; ended: number | null; absent: boolean; runtime?: number | null;
  instance?: string; process_key?: string; container_id?: string; container_state?: 'host' | 'docker' | 'unresolved' | 'unsupported';
}

export class LiveStats {
  private readonly meter: ReservationMeter;
  private readonly buckets = new Map<string, ReturnType<typeof bucket>>();
  private readonly clocks = new Map<string, { last: number; interval: number; jobs?: number }>();
  private readonly running = new Map<string, Map<string, JobRecord>>();
  private readonly changes = new Set<JobRecord>();
  private pruneAt = 0;

  constructor(private readonly db: Database, private readonly ownership?: OwnershipIndex) {
    this.meter = new ReservationMeter(ownership);
  }

  private row(host: string, now: number) {
    const hour = Math.floor(now / HOUR) * HOUR;
    const key = `${hour}/${host}`;
    const row = this.buckets.get(key) ?? bucket(hour, host);
    this.buckets.set(key, row);
    return row;
  }

  connect(host: string, now: number, interval: number) {
    if (this.clocks.has(host)) this.row(host, now).reconnects++;
    else this.clocks.set(host, { last: now, interval });
  }

  detach(host: string) {
    this.meter.detach(host);
    this.clocks.delete(host);
    this.running.delete(host);
  }

  private advance(host: string, until: number) {
    const clock = this.clocks.get(host)!;
    clock.last = Math.max(clock.last, until - 30 * DAY);
    while (clock.last + clock.interval <= until) {
      const first = clock.last + clock.interval;
      const row = this.row(host, first);
      const count = 1 + Math.floor((Math.min(until, row.hour + HOUR - 1) - first) / clock.interval);
      row.expected += count;
      clock.last += count * clock.interval;
    }
  }

  observe(point: LiveSample, expectedCards: number) {
    this.meter.observe(point);
    const { host, received_at: now } = point;
    const row = this.row(host, now);
    const clock = this.clocks.get(host) ?? { last: now, interval: point.interval_ms };
    this.clocks.set(host, clock);
    this.advance(host, now - clock.interval / 2);
    clock.last = now;
    clock.interval = point.interval_ms;
    row.samples++;
    row.covered_ms = Math.min(HOUR, row.covered_ms + point.interval_ms);
    row.expected++;
    if (point.quality === 'ok' && point.gpus.length >= expectedCards) row.valid++;
    row.lag_sum += now - point.sampled_at;
    if (point.cpu != null) { row.cpu_sum += point.cpu; row.cpu_count++; }
    for (const gpu of point.gpus) {
      if (gpu.util != null) { row.gpu_sum += gpu.util; row.gpu_count++; }
      if (gpu.power_w != null) { row.power_sum += gpu.power_w; row.power_count++; }
      if (gpu.temperature != null) row.max_temp = Math.max(row.max_temp ?? 0, gpu.temperature);
    }
    if (point.jobs_quality !== 'ok' || !point.jobs || point.jobs_sampled_at === clock.jobs) return;
    clock.jobs = point.jobs_sampled_at;
    const active = this.running.get(host) ?? new Map<string, JobRecord>();
    this.running.set(host, active);
    const seen = new Set<string>();
    for (const job of point.jobs) {
      const key = JSON.stringify([job.user, job.uuid, job.pid]);
      seen.add(key);
      const previous = active.get(key);
      const entry = previous && (previous.runtime ?? 0) <= (job.runtime_s ?? 0) ? previous : {
        host, account: job.user, uuid: job.uuid, pid: job.pid, first_seen: now, ended: null,
        last_seen: now, peak_mb: null, absent: false, runtime: job.runtime_s,
        instance: point.instance, process_key: job.process_key,
        container_id: job.container_id, container_state: job.container_state,
      };
      entry.last_seen = now;
      entry.runtime = job.runtime_s;
      entry.absent = false;
      entry.instance = point.instance;
      const peak = job.peak_mb ?? job.used_mb;
      if (peak != null) entry.peak_mb = Math.max(entry.peak_mb ?? 0, peak);
      active.set(key, entry);
      this.changes.add(entry);
    }
    for (const [key, entry] of active) {
      if (seen.has(key)) continue;
      if (!entry.absent) { entry.absent = true; continue; }
      entry.ended = now;
      this.changes.add(entry);
      active.delete(key);
    }
  }

  flush(now = Date.now()) {
    for (const [host, clock] of this.clocks) this.advance(host, now - clock.interval * 1.5);
    try {
      this.persist(now);
    } catch (error) {
      const overflow = Math.max(0, this.buckets.size - 4096) + Math.max(0, this.changes.size - 16384);
      while (this.buckets.size > 4096) this.buckets.delete(this.buckets.keys().next().value!);
      while (this.changes.size > 16384) this.changes.delete(this.changes.values().next().value!);
      if (overflow) console.warn(`[live] dropped ${overflow} pending records after storage failure`);
      throw error;
    }
    if (now >= this.pruneAt) this.pruneAt = now + HOUR;
    this.buckets.clear();
    this.meter.committed();
    this.changes.clear();
  }

  private persist(now: number) {
    const db = this.db;
    db.transaction(() => {
      const write = db.prepare(`INSERT INTO live_hourly VALUES (@hour,@host,@samples,@valid,@expected,@reconnects,
        @lag_sum,@cpu_sum,@cpu_count,@gpu_sum,@gpu_count,@power_sum,@power_count,@max_temp,@covered_ms)
        ON CONFLICT(hour,host) DO UPDATE SET samples=samples+excluded.samples,valid=valid+excluded.valid,
        expected=expected+excluded.expected,reconnects=reconnects+excluded.reconnects,lag_sum=lag_sum+excluded.lag_sum,
        cpu_sum=cpu_sum+excluded.cpu_sum,cpu_count=cpu_count+excluded.cpu_count,gpu_sum=gpu_sum+excluded.gpu_sum,
        gpu_count=gpu_count+excluded.gpu_count,power_sum=power_sum+excluded.power_sum,power_count=power_count+excluded.power_count,
        covered_ms=MIN(3600000,COALESCE(covered_ms,0)+excluded.covered_ms),
        max_temp=COALESCE(MAX(max_temp,excluded.max_temp),max_temp,excluded.max_temp)`);
      for (const row of this.buckets.values()) write.run(row);
      const jobs = db.prepare(`INSERT INTO live_job_history VALUES (@host,@account,@uuid,@pid,@first_seen,@last_seen,@ended,@peak_mb)
        ON CONFLICT(host,account,first_seen,uuid,pid) DO UPDATE SET last_seen=excluded.last_seen,
        ended=excluded.ended,peak_mb=excluded.peak_mb`);
      for (const entry of this.changes) jobs.run(entry);
      this.meter.persist(db,now);
      if (this.ownership) this.writeOwnerSegments(db, now);
      if (now >= this.pruneAt) {
        db.prepare('DELETE FROM gpu_reservations WHERE ends_at < ? OR cancelled_at < ?').run(now - 30 * DAY, now - 30 * DAY);
        db.prepare('DELETE FROM live_hourly WHERE hour < ?').run(now - 30 * DAY);
        db.prepare('DELETE FROM live_job_history WHERE last_seen < ?').run(now - 30 * DAY);
        db.prepare('DELETE FROM job_owner_segments WHERE ended_at < ?').run(now - 30 * DAY);
      }
    })();
  }

  /**
   * Persist ownership segments for ended jobs so personal history and usage can
   * be attributed "as observed". Only jobs resolved to a real member are kept;
   * shared / unclaimed / unknown / conflict histories stay absent, matching the
   * spec's "旧 root 历史保留未知".
   */
  private writeOwnerSegments(db: Database, now: number) {
    if (!this.ownership) return;
    const insert = db.prepare(`INSERT INTO job_owner_segments
      (host, account, uuid, pid, first_seen, process_key, started_at, ended_at,
       member_id, link_id, binding_id, source, observed_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const entry of this.changes) {
      if (entry.ended == null) continue;
      const sampling: LiveJob = {
        uuid: entry.uuid, pid: entry.pid, user: entry.account, used_mb: entry.peak_mb,
        process_key: entry.process_key, container_id: entry.container_id,
        container_state: entry.container_state,
      };
      const ownership = this.ownership.ownership(entry.host, entry.instance ?? '', now);
      const owned = resolveJobOwner(sampling, ownership);
      if (owned.member_id == null) continue;
      insert.run(entry.host, entry.account, entry.uuid, entry.pid, entry.first_seen,
        entry.process_key ?? null, entry.first_seen, entry.ended,
        owned.member_id, owned.link_id ?? null, owned.binding_id ?? null,
        owned.source, entry.ended, new Date().toISOString());
    }
  }
}

export function resourceReport(db: Database, now = Date.now()) {
  const query = db.prepare(`SELECT host, SUM(samples) samples, SUM(valid) valid, SUM(expected) expected,
    SUM(reconnects) reconnects, ROUND(SUM(lag_sum)/SUM(samples)) lag_ms, ROUND(SUM(cpu_sum)/SUM(cpu_count),1) cpu,
    ROUND(SUM(gpu_sum)/SUM(gpu_count),1) gpu, ROUND(SUM(power_sum)/SUM(power_count),1) power,
    MAX(max_temp) max_temp FROM live_hourly WHERE hour > ? AND hour <= ? GROUP BY host ORDER BY host`);
  const end = Math.floor(now / HOUR) * HOUR;
  const start = end - DAY;
  const rows = db.prepare(`SELECT host,hour,valid,samples,expected,reconnects,covered_ms FROM live_hourly
    WHERE hour >= ? AND hour <= ? ORDER BY host,hour`).all(start, end) as ReturnType<typeof bucket>[];
  const completed = new Map<string, { host: string; hours: number; valid: number; samples: number;
    expected: number; reconnects: number; timeline: Array<number | null>; coverage: Array<number | null> }>();
  for (const row of rows) {
    const report = completed.get(row.host) ?? { host: row.host, hours: 0, valid: 0, samples: 0,
      expected: 0, reconnects: 0, timeline: Array<number | null>(24).fill(null), coverage: Array<number | null>(24).fill(null) };
    completed.set(row.host, report);
    if (row.hour === end) continue;
    report.reconnects += row.reconnects;
    if (!row.expected) continue;
    report.hours++;
    report.valid += row.valid;
    report.samples += row.samples;
    report.expected += row.expected;
    const index = (row.hour - start) / HOUR;
    report.timeline[index] = 100 * row.valid / row.expected;
    if (row.covered_ms != null) report.coverage[index] = 100 * row.covered_ms / HOUR;
  }
  return { day: query.all(now - DAY, now), week: query.all(now - 7 * DAY, now),
    completed_day: [...completed.values()], completed_until: end };
}

export interface MemberJobHistoryRow {
  pid: number;
  first_seen: number;
  last_seen: number;
  ended: number | null;
  peak_mb: number | null;
  host: string;
  account: string;
  uuid: string;
  source: string;
  binding_id: number | null;
}

/**
 * A member's GPU job history, attributed via the ownership segments written at
 * observation time (container-root jobs count for the bound member, native
 * jobs for the linked account). Ungathered / shared / unclaimed / unknown jobs
 * never appear because no segment row was written for them.
 */
export function memberJobHistory(db: Database, memberId: number, now = Date.now(), limit = 10): MemberJobHistoryRow[] {
  return db.prepare(`SELECT h.host, h.account, h.uuid, h.pid, h.first_seen, h.last_seen, h.ended, h.peak_mb,
      s.source, s.binding_id
    FROM job_owner_segments s
    JOIN live_job_history h
      ON h.host = s.host AND h.account = s.account AND h.uuid = s.uuid
     AND h.pid = s.pid AND h.first_seen = s.first_seen
    WHERE s.member_id = ? AND h.last_seen >= ?
    ORDER BY h.last_seen DESC LIMIT ?`)
    .all(memberId, now - 30 * 86400000, limit) as MemberJobHistoryRow[];
}

export function captureEvidence(db: Database, live: LiveWindow, host: string, fingerprint: string) {
  const points = live.history(host);
  const last = points.at(-1);
  if (!last) return;
  const peak = (values: Array<number | null>) => values.reduce<number | null>((maximum, value) =>
    value == null ? maximum : Math.max(maximum ?? 0, value), null);
  const cards = points.flatMap(point => point.gpus);
  try {
    db.prepare(`INSERT OR IGNORE INTO alert_evidence SELECT id,?,?,?,?,?,? FROM alerts
      WHERE host_name=? AND fingerprint=? AND status IN ('active','acknowledged') ORDER BY id LIMIT 1`)
      .run(last.sampled_at, peak(points.map(point => point.cpu)), peak(points.map(point => point.memory)),
        peak(cards.map(card => card.temperature)), peak(cards.map(card => card.util)),
        peak(cards.map(card => card.total_mb && card.used_mb != null ? card.used_mb * 100 / card.total_mb : null)), host, fingerprint);
  } catch (error) {
    console.warn('[live] could not save alert evidence', error);
  }
}
