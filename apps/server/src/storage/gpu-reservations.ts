import type { AppConfig } from '../config/config';
import { loadEffectiveSettings } from '../config/service';
import type { LiveWindow } from '../runtime/telemetry';
import { listSilences } from './alerts';
import { bindings, charge, DAY, MINUTE, promotions, reliableJobs, savePromotions, usage, waitingUntil, windowAt, type Booking } from './reservation-usage';
import { getOwnershipIndex, resolveJobOwner } from '../runtime/job-owner';

type Database = import('better-sqlite3').Database;
type Limits = { quota: number; daily_minutes: number | null; weekly_minutes: number | null };
const defaults: Limits = { quota: 2, daily_minutes: null, weekly_minutes: null };

export class ReservationError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function timezone(db: Database) {
  const tz = loadEffectiveSettings(db).monitoring?.timezone;
  return typeof tz === 'string' && tz ? tz : 'Asia/Shanghai';
}

function duringMaintenance(window: ReturnType<typeof listSilences>[number], host: string, group: string) {
  return window.scope_type === 'all' || (window.scope_type === 'host' && window.scope === host)
    || (window.scope_type === 'group' && window.scope === group);
}

function limits(db: Database, member: number): Limits {
  return db.prepare('SELECT quota,daily_minutes,weekly_minutes FROM gpu_quotas WHERE member_id=?').get(member) as Limits ?? defaults;
}

function memberRows(db: Database, member: number, now: number) {
  return db.prepare('SELECT * FROM gpu_reservations WHERE member_id=? AND ends_at > ? ORDER BY id')
    .all(member,now-30*DAY) as Booking[];
}

function enforceBudget(rows: Booking[], limit: Limits, start: number, end: number, now: number, zone: string) {
  for (const weekly of [false,true]) {
    const minutes = weekly ? limit.weekly_minutes : limit.daily_minutes;
    if (minutes == null) continue;
    let cursor = start;
    while (cursor < end) {
      const window = windowAt(cursor,zone,weekly);
      const until = Math.min(window.end,end);
      if (until <= cursor || charge(rows,window.start,window.end,now) + until-cursor > minutes*MINUTE) {
        throw new ReservationError(409, weekly ? '超出每周 GPU 小时额度' : '超出每日 GPU 小时额度');
      }
      cursor = until;
    }
  }
}

function activeRows(db: Database, now: number) {
  return db.prepare(`SELECT slot.*,member.display_name FROM gpu_reservations slot
    JOIN members member ON member.id=slot.member_id WHERE ends_at > ? AND cancelled_at IS NULL ORDER BY slot.id`)
    .all(now) as Array<Booking & { display_name: string }>;
}

type Block = { host: string; uuid: string | null; gpu_index: number | null; starts_at: number; ends_at: number;
  kind: 'busy' | 'mine' | 'queued' | 'maintenance' };

export function reservations(db: Database, config: AppConfig, memberId: number | null, now = Date.now(), live?: LiveWindow) {
  const allowed = bindings(db,now);
  const groups = new Map(config.servers.map(server => [server.name, server.group || '未分组']));
  const visible = (host: string) => groups.has(host) && (memberId == null || allowed.has(memberId+'/'+host));
  const latest = new Map(live?.latest(now).filter(point => visible(point.host)).map(point => [point.host, point]));
  const devices = [...latest.values()].flatMap(point => point.gpus.map(gpu =>
    ({host:point.host, uuid:gpu.uuid, gpu_index:gpu.index, name:gpu.name})));
  const windows = listSilences(db).filter(w => Date.parse(w.ends_at) > now && Date.parse(w.starts_at) < now+8*DAY);
  const byCard = new Map<string,Booking[]>();
  const calendar: Block[] = [];
  const conflicts: Array<{host:string; uuid:string; gpu_index:number}> = [];
  const items = [];
  const active = activeRows(db,now);
  const promoted = promotions(active,allowed,now);
  for (const row of active) {
    const { member_id, display_name, host, uuid, gpu_index, starts_at, ends_at, id } = row;
    if (memberId != null && !visible(host)) continue;
    const owner = allowed.get(member_id+'/'+host);
    const eligible = groups.has(host) && !!owner;
    const key = JSON.stringify([host,uuid]);
    const prior = byCard.get(key) ?? [];
    const ahead = prior.filter(slot => slot.starts_at < ends_at && starts_at < slot.ends_at).length;
    if (eligible) { prior.push(row); byCard.set(key,prior); }
    const mine = memberId === member_id;
    if (eligible) calendar.push({host,uuid,gpu_index,starts_at,ends_at,kind: !mine && memberId != null ? 'busy'
      : ahead ? 'queued' : mine ? 'mine' : 'busy'});
    const maintenance = windows.some(w => duringMaintenance(w,host,groups.get(host) ?? '')
      && Date.parse(w.starts_at) < ends_at && Date.parse(w.ends_at) > Math.max(now,starts_at));
    const status = !eligible ? 'inactive' : maintenance ? 'maintenance' : ahead ? 'queued' : 'confirmed';
    const point = latest.get(host);
    let conflict: boolean | null = null;
    if (status === 'confirmed' && starts_at <= now && point && reliableJobs(point,now) && point.gpus.some(g=>g.uuid === uuid)) {
      const jobsHere = point.jobs!.filter(job => job.uuid === uuid);
      const ownersHere = jobsHere.map(job =>
        resolveJobOwner(job, getOwnershipIndex(db).ownership(host, point.instance ?? '', now)));
      // A named conflict requires a verified other member owning a job on the
      // card. Shared / unclaimed / unknown / conflict stays a busy card whose
      // owner is unresolved ("归属待确认"), never a named conflict.
      const verifiedOther = ownersHere.some(entry =>
        (entry.source === 'account' || entry.source === 'container') && entry.member_id != null && entry.member_id !== member_id);
      const verifiedSelf = ownersHere.some(entry =>
        (entry.source === 'account' || entry.source === 'container') && entry.member_id === member_id);
      conflict = verifiedOther ? true : jobsHere.length ? (verifiedSelf ? false : null) : null;
      // The viewer warning fires only for their own verified job inside someone
      // else's active reservation.
      if (memberId != null && !mine) {
        const myJob = ownersHere.some(entry => entry.member_id === memberId);
        if (myJob) conflicts.push({host,uuid,gpu_index});
      }
    }
    if (memberId !== null && (!mine || !eligible)) continue;
    items.push({id,host,uuid,gpu_index,starts_at,ends_at,ahead,status,conflict,
      available_from:promoted.get(id) ?? row.available_from ?? starts_at,
      ...(memberId == null ? {member_id,display_name} : {})});
  }
  for (const [host,group] of groups) {
    if (!visible(host)) continue;
    for (const w of windows) if (duringMaintenance(w,host,group)) {
      calendar.push({host,uuid:null,gpu_index:null,kind:'maintenance',starts_at:Date.parse(w.starts_at),ends_at:Date.parse(w.ends_at)});
    }
  }
  const zone = timezone(db);
  const day = windowAt(now,zone,false), week = windowAt(now,zone,true);
  const summary = (rows: Booking[]) => ({
    day_used: charge(rows,day.start,day.end,now) / MINUTE,
    week_used: charge(rows,week.start,week.end,now) / MINUTE,
    usage:usage(rows,now),
  });
  const common = {now,timezone:zone,items,calendar,conflicts,devices};
  if (memberId !== null) {
    const rows = memberRows(db,memberId,now).filter(row => visible(row.host));
    for (const row of rows) row.available_from = promoted.get(row.id) ?? row.available_from;
    return {...common,...limits(db,memberId), ...summary(rows)};
  }
  const rows = db.prepare('SELECT * FROM gpu_reservations WHERE ends_at>?').all(now-30*DAY) as Booking[];
  const grouped = new Map<number,Booking[]>();
  for (const row of rows) {
    row.available_from = promoted.get(row.id) ?? row.available_from;
    const list = grouped.get(row.member_id) ?? [];
    list.push(row);
    grouped.set(row.member_id,list);
  }
  const members = db.prepare(`SELECT m.id member_id,m.display_name,COALESCE(q.quota,?) quota,q.daily_minutes,q.weekly_minutes
    FROM members m LEFT JOIN gpu_quotas q ON q.member_id=m.id WHERE m.status='active' ORDER BY display_name,m.id`)
    .all(defaults.quota) as Array<Limits & {member_id:number;display_name:string}>;
  return {...common, usage:usage(rows,now),members:members.map(member=>({...member,...summary(grouped.get(member.member_id) ?? [])}))};
}

function updateQuota(db: Database, body: Record<string,unknown>) {
  const id = body.member_id;
  const limit = body.quota;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || typeof limit !== 'number'
    || !Number.isInteger(limit) || limit < 0 || limit > 8) throw new ReservationError(400,'每人预约上限须为 0 到 8 条');
  const current = limits(db,id);
  function minutes(key: 'daily_minutes'|'weekly_minutes') {
    const value = body[key] === undefined ? current[key] : body[key];
    if (value === null) return null;
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || !Number.isSafeInteger(value*MINUTE)) {
      throw new ReservationError(400,'GPU 时间额度须为非负整数分钟，留空表示不限');
    }
    return value;
  }
  const changed = db.prepare(`INSERT INTO gpu_quotas(member_id,quota,daily_minutes,weekly_minutes)
    SELECT id,?,?,? FROM members WHERE id=? AND status='active' ON CONFLICT(member_id) DO UPDATE SET
    quota=excluded.quota,daily_minutes=excluded.daily_minutes,weekly_minutes=excluded.weekly_minutes`)
    .run(limit,minutes('daily_minutes'),minutes('weekly_minutes'),id);
  if (!changed.changes) throw new ReservationError(404,'成员不存在或已停用');
}

export function changeReservation(db: Database, config: AppConfig, memberId: number | null,
  body: Record<string, unknown>, live?: LiveWindow, now = Date.now()) {
  return db.transaction(() => {
    db.prepare('DELETE FROM gpu_reservations WHERE ends_at <= ? OR cancelled_at <= ?').run(now-30*DAY,now-30*DAY);
    if (body.action === 'cancel' && Number.isSafeInteger(body.id)) {
      const cancelled = db.prepare(`UPDATE gpu_reservations SET cancelled_at=? WHERE id=? AND ends_at>?
        AND cancelled_at IS NULL AND (? IS NULL OR member_id=?) RETURNING host,uuid`)
        .get(now,body.id,now,memberId,memberId) as {host:string; uuid:string} | undefined;
      if (!cancelled) throw new ReservationError(404, '预约已结束或不存在');
      savePromotions(db,now);
    } else if (memberId === null && body.action === 'quota') {
      updateQuota(db,body);
    } else if (memberId !== null && body.action === 'reserve') {
      const { host, uuid, minutes } = body;
      const start = body.starts_at ?? now;
      if (typeof host !== 'string' || typeof uuid !== 'string' || !uuid || typeof start !== 'number' || !Number.isSafeInteger(start)
        || start < now || start > now + 7 * 86400000 || typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 15 || minutes > 480) {
        throw new ReservationError(400, '请选择未来 7 天内的开始时间，时长 15 至 480 分钟');
      }
      const end = start + minutes * MINUTE;
      const server = config.servers.find(entry => entry.name === host);
      const allowed = bindings(db,now);
      if (!server || !allowed.has(`${memberId}/${host}`)) throw new ReservationError(403, '需要有效的主机账号绑定');
      const point = live?.latest(now).find(sample => sample.host === host);
      const gpu = point?.gpus.find(card => card.uuid === uuid);
      if (!point || !gpu || point.quality !== 'ok' || now - point.received_at > Math.max(5000, point.interval_ms * 3)
        || Math.abs(now - point.sampled_at) > Math.max(15000, point.interval_ms * 3)) {
        throw new ReservationError(409, 'GPU 采样过期或缺失，请刷新后重试');
      }
      if (listSilences(db).some(w => duringMaintenance(w,host,server.group || '未分组')
        && Date.parse(w.starts_at) < end && Date.parse(w.ends_at) > start)) {
        throw new ReservationError(409, '时段与维护窗口重叠');
      }
      savePromotions(db,now,allowed);
      const rows = memberRows(db,memberId,now);
      const active = rows.filter(row => !row.cancelled_at && row.ends_at>now && allowed.has(memberId+'/'+row.host));
      if (active.some(row=>row.host===host && row.uuid===uuid && row.starts_at<end && start<row.ends_at)) {
        throw new ReservationError(409,'你已预约这张卡的重叠时段');
      }
      const limit = limits(db,memberId);
      if (active.length >= limit.quota) throw new ReservationError(409, '已达到预约上限，候补也占用名额');
      enforceBudget(rows,limit,start,end,now,timezone(db));
      const prior = activeRows(db,now).filter(row => row.host===host && row.uuid===uuid && allowed.has(row.member_id+'/'+host));
      db.prepare(`INSERT INTO gpu_reservations(member_id,host,uuid,gpu_index,starts_at,ends_at,available_from) VALUES (?,?,?,?,?,?,?)`)
        .run(memberId,host,uuid,gpu.index,start,end,waitingUntil(prior,start,end));
    } else {
      throw new ReservationError(400, '无效的预约操作');
    }
    return reservations(db, config, memberId, now, live);
  }).immediate();
}
