import { normalizeDt, toLocalWall } from '../runtime/schedule-time';
import { resolveJobOwner, type OwnershipIndex } from '../runtime/job-owner';
import type { LiveSample } from '../runtime/telemetry';

type Database = import('better-sqlite3').Database;
export const DAY = 86400000;
export const MINUTE = 60000;

export interface Booking {
  id: number; host: string; uuid: string; gpu_index: number; member_id: number;
  starts_at: number; ends_at: number; cancelled_at: number | null; available_from: number | null;
  used_ms: number; observed_ms: number;
}

export function bindings(db: Database, now: number) {
  const links = db.prepare(`SELECT link.host_name,link.member_id,link.username FROM server_account_links link
    JOIN members member ON member.id=link.member_id AND member.status='active'
    JOIN host_user_snapshot account ON account.host_name=link.host_name AND account.username=link.username
    WHERE link.status IN ('auto','confirmed') AND link.disabled_at IS NULL
      AND (link.expires_at IS NULL OR julianday(link.expires_at) > julianday(?, 'unixepoch'))`)
    .all(now / 1000) as Array<{ host_name: string; member_id: number; username: string }>;
  const result = new Map<string,Set<string>>();
  for (const row of links) {
    const key = row.member_id + '/' + row.host_name;
    const users = result.get(key) ?? new Set<string>();
    users.add(row.username);
    result.set(key,users);
  }
  return result;
}

export function waitingUntil(prior: Booking[], start: number, end: number) {
  return prior.reduce((result,slot) => slot.starts_at < end && slot.ends_at > start ? Math.max(result,slot.ends_at) : result,start);
}

// Project promotions on read. Persist them in the next mutation or stats transaction,
// including when an account expires without an explicit cancellation.
export function promotions(rows: Booking[], allowed: ReturnType<typeof bindings>, now: number) {
  const byCard = new Map<string,Booking[]>();
  const starts = new Map<number,number>();
  for (const row of rows) {
    if (!allowed.has(row.member_id+'/'+row.host)) continue;
    const key = JSON.stringify([row.host,row.uuid]);
    const prior = byCard.get(key) ?? [];
    const current = row.available_from ?? row.starts_at;
    if (current > Math.max(row.starts_at,now)) {
      const next = Math.max(now,waitingUntil(prior,row.starts_at,row.ends_at));
      if (next !== current) starts.set(row.id,next);
    }
    prior.push(row);
    byCard.set(key,prior);
  }
  return starts;
}

export function savePromotions(db: Database, now: number, allowed?: ReturnType<typeof bindings>) {
  if (!db.prepare('SELECT 1 FROM gpu_reservations WHERE ends_at>? AND cancelled_at IS NULL AND available_from>MAX(starts_at,?) LIMIT 1').get(now,now)) return;
  const rows = db.prepare('SELECT * FROM gpu_reservations WHERE ends_at>? AND cancelled_at IS NULL ORDER BY id').all(now) as Booking[];
  const updates = promotions(rows,allowed ?? bindings(db,now),now);
  const write = db.prepare('UPDATE gpu_reservations SET available_from=? WHERE id=?');
  for (const [id,start] of updates) write.run(start,id);
}

export function windowAt(time: number, zone: string, weekly: boolean) {
  const wall = toLocalWall(new Date(time),zone);
  wall.setUTCHours(0,0,0,0);
  if (weekly) wall.setUTCDate(wall.getUTCDate() - (wall.getUTCDay()+6)%7);
  const start = normalizeDt(wall,zone).getTime();
  wall.setUTCDate(wall.getUTCDate() + (weekly ? 7 : 1));
  return { start, end: normalizeDt(wall,zone).getTime() };
}

export function charge(rows: Booking[], start: number, end: number, now: number) {
  // Waiting requests hold their full budget. Release time spent waiting on promotion or cancellation.
  return rows.reduce((sum,row) => {
    const available = row.available_from ?? row.starts_at;
    const waiting = !row.cancelled_at && row.ends_at > now && available > Math.max(now,row.starts_at);
    const from = Math.max(start,waiting ? row.starts_at : available);
    return sum + Math.max(0, Math.min(row.cancelled_at ?? row.ends_at,end) - from);
  },0);
}

export function usage(rows: Booking[], now: number) {
  const result = { reserved_ms:0, observed_ms:0, used_ms:0, completed:0, used:0, unused:0, unknown:0, cancelled:0 };
  for (const row of rows) {
    const from = row.available_from ?? row.starts_at;
    const until = Math.min(row.cancelled_at ?? row.ends_at,now);
    if (row.cancelled_at != null) result.cancelled++;
    if (until <= from) continue;
    const duration = until - from;
    result.reserved_ms += duration;
    result.observed_ms += Math.min(duration,row.observed_ms);
    result.used_ms += Math.min(duration,row.used_ms);
    if (row.cancelled_at != null || row.ends_at > now) continue;
    result.completed++;
    if (row.used_ms > 0) result.used++;
    else if (row.observed_ms >= duration * .95) result.unused++;
    else result.unknown++;
  }
  return result;
}

export function reliableJobs(point: LiveSample | undefined, now: number) {
  if (!point || point.quality !== 'ok' || !point.jobs || point.jobs_quality !== 'ok'
    || point.jobs_sampled_at == null || now - point.received_at > point.interval_ms * 3
    || Math.abs(now - point.sampled_at) > 15000 || Math.abs(now - point.jobs_sampled_at) > 30000) return false;
  return true;
}

interface Observation {
  host: string; start: number; end: number;
  /** Card uuid → usernames observed running (unresolved jobs keep the raw account). */
  users: Map<string, Set<string>>;
  /** Card uuid → member ids that own a job observed running on the card. */
  owners: Map<string, Set<number>>;
}

// Accumulate disjoint intervals in memory, then write only reservation totals at the usual stats flush.
export class ReservationMeter {
  private previous = new Map<string, LiveSample>();
  private pending: Observation[] = [];
  constructor(private readonly ownership?: OwnershipIndex) {}
  detach(host: string) { this.previous.delete(host); }

  observe(point: LiveSample) {
    const prev = this.previous.get(point.host);
    if (!reliableJobs(point,point.received_at)) { this.detach(point.host); return; }
    if (prev?.stream === point.stream && prev?.jobs_sampled_at === point.jobs_sampled_at) return;
    this.previous.set(point.host,point);
    if (!prev || prev.stream !== point.stream || point.jobs_sampled_at! <= prev.jobs_sampled_at!
      || point.jobs_sampled_at! - prev.jobs_sampled_at! > 30000 || point.received_at <= prev.received_at
      || point.received_at - prev.received_at > 30000) return;
    const users = new Map<string,Set<string>>();
    const owners = new Map<string,Set<number>>();
    for (const gpu of point.gpus) {
      if (prev.gpus.some(g => g.uuid === gpu.uuid)) { users.set(gpu.uuid,new Set()); owners.set(gpu.uuid,new Set()); }
    }
    const prior = new Set(prev.jobs!.map(job => JSON.stringify([job.uuid,job.user])));
    const ownership = this.ownership ? this.ownership.ownership(point.host, point.instance ?? '', point.received_at) : undefined;
    for (const job of point.jobs!) {
      if (!prior.has(JSON.stringify([job.uuid,job.user]))) continue;
      const resolved = ownership ? resolveJobOwner(job, ownership) : undefined;
      if (resolved?.member_id != null) owners.get(job.uuid)?.add(resolved.member_id);
      else users.get(job.uuid)?.add(job.user);
    }
    if (!users.size && !owners.size) return;
    this.pending.push({ host:point.host, start:prev.received_at, end:point.received_at, users, owners });
    if (this.pending.length > 8192) this.pending.splice(0,1024);
  }

  persist(db: Database, now: number) {
    savePromotions(db,now);
    if (!this.pending.length) return;
    const since = this.pending.reduce((start,item) => Math.min(start,item.start),now);
    const rows = db.prepare(`SELECT * FROM gpu_reservations WHERE ends_at > ? AND starts_at < ?
      AND (cancelled_at IS NULL OR cancelled_at > ?)`).all(since,now,since) as Booking[];
    if (!rows.length) return;
    const accounts = bindings(db,now);
    const write = db.prepare('UPDATE gpu_reservations SET observed_ms=observed_ms+?, used_ms=used_ms+? WHERE id=?');
    for (const row of rows) {
      const owners = accounts.get(row.member_id+'/'+row.host);
      if (!owners) continue;
      let observed = 0, used = 0;
      for (const sample of this.pending) {
        if (sample.host !== row.host) continue;
        const users = sample.users.get(row.uuid);
        const memberOwners = sample.owners.get(row.uuid);
        if (!users && !memberOwners) continue;
        const duration = Math.min(sample.end,row.cancelled_at ?? row.ends_at) - Math.max(sample.start,row.available_from ?? row.starts_at);
        if (duration <= 0) continue;
        observed += duration;
        if (memberOwners?.has(row.member_id) || (owners && [...users!].some(name => owners.has(name)))) used += duration;
      }
      if (observed) write.run(observed,used,row.id);
    }
  }

  committed() { this.pending = []; }
}
