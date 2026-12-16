import type { HostSummaryRow, ReservationData } from '../api-types';
import type { LiveJob, LiveSample } from '../telemetry';
import { displayCards, liveFrame, memoryPercent, usableGpu, type GpuSnapshot } from './live-data';
import { classifyCard, jobsIssue } from './resource-watch';

export const RACK_PAGE = 16;

/** Chinese label for an ownership source resolved by the server. */
export const OWNER_SOURCE_LABEL: Record<string, string> = {
  account: '账号已关联', container: '容器已绑定', shared: '共享容器',
  unclaimed: '容器未绑定', conflict: '归属冲突', unknown: '归属未知',
};

/**
 * One-line matrix summary for a card. The count prefers the collector's
 * `jobs_total` so a member's filtered list never looks idle; names are only
 * spelled out when `allowNames` is set (admins, not public/fullscreen).
 */
export function processSummary(jobs: LiveJob[] | null | undefined, jobsTotal?: number | null, allowNames = false): string | null {
  const count = jobsTotal != null ? jobsTotal : jobs ? jobs.length : null;
  if (count == null || count === 0) return null;
  if (!allowNames) return `${count} 进程`;
  const names = Array.from(new Set((jobs ?? [])
    .map(job => job.owner?.source && job.owner.source !== 'unclaimed' ? job.owner.display_name : undefined)
    .filter((name): name is string => !!name)));
  const who = names.length > 1 ? `${names[0]} 等 ${names.length} 人` : names[0];
  return who ? `${who} · ${count} 进程` : `${count} 进程`;
}

export function nextNode(hosts: HostSummaryRow[], current?: string) {
  const index = hosts.findIndex(host => host.name === current);
  return hosts[index + 1]?.name ?? hosts[0]?.name ?? null;
}

export function matrixRow(host: HostSummaryRow, points: LiveSample[], snapshot: GpuSnapshot | undefined,
  now: number, bookings?: ReservationData['items']) {
  const frame = liveFrame(points, now);
  const { latest, fresh } = frame;
  const devices = displayCards(points, snapshot);
  // A count without the device list doesn't tell us the missing GPU's index or UUID.
  const missing = Math.max(0, (snapshot?.cards ?? 0) - devices.length);
  for (let i = 0; i < missing; i++) devices.push({ index: null, name: '', missing: true,
    util: null, used_mb: null, total_mb: null, temperature: null });
  const jobStatus = latest && fresh ? jobsIssue(latest, now) : null;
  const jobsKnown = latest && !jobStatus && !!latest.jobs;
  const active = bookings?.filter(slot => slot.host === host.name && slot.starts_at <= now && now < slot.ends_at
    && (slot.status === 'confirmed' || slot.status === 'maintenance'));
  const cards = devices.map(card => {
    const current = fresh && !card.missing ? latest?.gpus.find(item => item.uuid === card.uuid) : undefined;
    const valid = current && usableGpu(current) ? current : null;
    const slot = active?.find(item => item.uuid === card.uuid);
    const allocation = host.silenced ? '维护中' : slot?.status === 'maintenance' ? '维护冲突' : slot ? '已预约' : null;
    const processes = jobsKnown && current ? latest.jobs!.filter(job => job.uuid === current.uuid) : null;
    // Idle detection must use the full-card process total so a member's
    // visibility-filtered list never makes an occupied card look free.
    const jobs = !jobsKnown || !current ? null : (current.jobs_total ?? processes!.length);
    const state = card.missing ? '缺测' : !latest ? '巡检快照' : !fresh ? frame.status
      : current ? classifyCard(points, current, now) : '状态未知';
    const bookingKnown = !!bookings && !!card.uuid;
    const canCheck = !!valid && jobs !== null && bookingKnown;
    const idle = canCheck && host.online && !allocation && !jobs && state === '空闲候选';
    const summary = jobsKnown && current ? processSummary(processes, current.jobs_total) : null;
    return { card, valid, jobs, processes, jobsTotal: current?.jobs_total ?? null, summary, allocation, bookingKnown, state, canCheck, idle };
  });
  return { host, points, cards, jobStatus, ...frame };
}

export type MatrixRow = ReturnType<typeof matrixRow>;

export function matrixTotals(rows: MatrixRow[]) {
  const cards = rows.flatMap(row => row.cards);
  const valid = cards.flatMap(item => item.valid ? [item.valid] : []);
  return { valid: valid.length, total: cards.length, memory: memoryPercent(valid),
    idle: cards.some(item => item.canCheck) ? cards.filter(item => item.idle).length : null };
}

export function nodeState(host: HostSummaryRow): 'offline' | 'warning' | 'online' {
  if (!host.online) return 'offline';
  return host.active_alert_count ? 'warning' : 'online';
}

export function averageLoad(hosts: HostSummaryRow[], key: 'cpu_percent' | 'memory_percent'): number | null {
  const values = hosts.flatMap(host => {
    const value = host[key];
    return host.online && value !== null && Number.isFinite(value) ? [value] : [];
  });
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

export function rackSelection(hosts: HostSummaryRow[], selected: string | null) {
  const host = hosts.find(item => item.name === selected)
    ?? hosts.find(item => item.online && item.active_alert_count)
    ?? hosts.find(item => item.online)
    ?? hosts[0];
  const page = host ? Math.floor(hosts.indexOf(host) / RACK_PAGE) : 0;
  return { host, page, visible: hosts.slice(page * RACK_PAGE, (page + 1) * RACK_PAGE) };
}

export function rackPosition(index: number, count: number) {
  const columns = Math.ceil(Math.sqrt(count));
  const rows = Math.ceil(count / columns);
  const column = index % columns - (columns - 1) / 2;
  const row = Math.floor(index / columns) - (rows - 1) / 2;
  return { left: 360 + (column - row) * 74, top: 196 + (column + row) * 34 };
}
