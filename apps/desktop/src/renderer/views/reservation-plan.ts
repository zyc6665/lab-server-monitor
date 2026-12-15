import type { CalendarBlock, ReservationData } from '../api-types';
import type { MemberNotice } from '../../shared/member-notices';

const MINUTE = 60000;
type Device = {host:string;uuid:string};

export function blocked(calendar: CalendarBlock[], device: Device, start: number, end: number) {
  return calendar.some(block => block.host === device.host && (!block.uuid || block.uuid === device.uuid)
    && block.starts_at < end && start < block.ends_at);
}

// A window can first become available only at the requested time or the end of a blocking interval.
export function availableGroup<T extends Device>(devices: T[], calendar: CalendarBlock[], now: number, count: number, minutes: number) {
  if (!Number.isInteger(minutes) || minutes < 15 || minutes > 480 || !Number.isInteger(count) || count < 1) return null;
  const hosts = new Map<string,T[]>();
  for (const device of devices) {
    const cards = hosts.get(device.host) ?? [];
    if (!cards.some(card => card.uuid === device.uuid)) cards.push(device);
    hosts.set(device.host,cards);
  }
  let best: {start:number;cards:T[]} | null = null;
  for (const [host,cards] of hosts) {
    if (cards.length < count) continue;
    const blocks = calendar.filter(block => block.host === host && block.ends_at > now);
    const ends = blocks.map(block => Math.ceil(block.ends_at / MINUTE)*MINUTE);
    for (const start of [...new Set([now,...ends])].sort((a,b)=>a-b)) {
      if (start > now + 7*86400000 || (best && start >= best.start)) break;
      const free = cards.filter(card => !blocked(blocks,card,start,start+minutes*MINUTE));
      if (free.length >= count) { best = {start,cards:free.slice(0,count)}; break; }
    }
  }
  return best;
}

export class ReservationWatch {
  private waiting = new Set<number>();
  private sent = new Set<string>();
  observe(data: ReservationData, now: number, muted: boolean) {
    const notices: Array<{kind:MemberNotice;label:string}> = [];
    const keep = new Set<string>();
    const active = new Set<number>();
    const signal = (item:{host:string;gpu_index:number}, key:string, kind:MemberNotice) => {
      keep.add(key);
      if (muted || this.sent.has(key)) return;
      this.sent.add(key);
      notices.push({kind,label:item.host + ' · GPU ' + item.gpu_index});
    };
    for (const slot of data.items) {
      if (slot.ends_at <= now) continue;
      active.add(slot.id);
      // Keep threshold receipts for the slot's lifetime, even across clock corrections.
      keep.add('ten/'+slot.id);
      keep.add('thirty/'+slot.id);
      if (slot.conflict !== false) keep.add('owner/'+slot.id);
      if (slot.status === 'queued') this.waiting.add(slot.id);
      if (slot.status !== 'confirmed') continue;
      if (this.waiting.has(slot.id) && !muted) {
        signal(slot,'promoted/'+slot.id,'promoted');
        this.waiting.delete(slot.id);
      }
      if (slot.starts_at > now) continue;
      if (slot.conflict) signal(slot,'owner/'+slot.id,'conflict');
      const remaining = slot.ends_at-now;
      const duration = slot.ends_at - (slot.available_from ?? slot.starts_at);
      if (remaining <= 10*MINUTE && duration > 10*MINUTE) signal(slot,'ten/'+slot.id,'expiry10');
      else if (remaining <= 30*MINUTE && duration > 30*MINUTE) signal(slot,'thirty/'+slot.id,'expiry30');
    }
    for (const item of data.conflicts ?? []) signal(item,JSON.stringify([item.host,item.uuid]),'conflict');
    for (const id of this.waiting) if (!active.has(id)) this.waiting.delete(id);
    for (const key of this.sent) if (!keep.has(key)) this.sent.delete(key);
    return notices;
  }
}
