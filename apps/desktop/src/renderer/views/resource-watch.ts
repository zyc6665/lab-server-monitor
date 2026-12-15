import { isFresh, type LiveGpu, type LiveSample } from '../telemetry';
import { freeMemory, matchingCards, usableGpu } from './live-data';

export interface CardRule { model: string; count: number; minimum: number }

export function quietHours(hour: number, from: number, until: number): boolean {
  return from > until ? hour >= from || hour < until : hour >= from && hour < until;
}

export function jobsIssue(point: LiveSample, now: number) {
  if (point.jobs_quality === 'error') return '作业查询失败';
  if (point.jobs_quality === 'unsupported') return '不支持作业查询';
  const age = point.sampled_at - (point.jobs_sampled_at ?? point.sampled_at) + Math.max(0, now - point.received_at);
  if (!isFresh(point, now) || point.jobs_quality === 'stale' || age > 30_000) return '作业数据过期';
  if (!point.jobs && point.jobs_quality !== 'ok') return '等待作业归属更新';
  return null;
}

function risk(card: LiveGpu) {
  return (card.temperature ?? 0) >= 85 || (card.ecc_uncorrected ?? 0) > 0 || !!((card.throttle_mask ?? 0) & 0xe8);
}

function continuous(previous: LiveSample, next: LiveSample) {
  return previous.stream === next.stream && next.seq === previous.seq + 1 && next.sampled_at > previous.sampled_at
    && next.sampled_at - previous.sampled_at <= 1.75 * Math.max(previous.interval_ms, next.interval_ms);
}

function idle(card: LiveGpu) {
  return usableGpu(card) && card.busy === false && !risk(card) && card.util! <= 5 && card.used_mb! < card.total_mb! * .1;
}

export function classifyCard(points: LiveSample[], card: LiveGpu, now: number) {
  const latest = points.at(-1);
  if (!latest || !isFresh(latest, now)) return '状态未知';
  if (risk(card)) return '硬件风险';
  if (!usableGpu(card)) return '状态未知';
  if (freeMemory(card)! <= card.total_mb! * .05) return '资源紧张';
  if (card.util! > 5) return '计算中';
  const occupied = card.used_mb! >= card.total_mb! * .1;
  if (!occupied && (!idle(card) || jobsIssue(latest, now))) return card.busy ? '作业占用中' : '低负载';
  for (let index = points.length - 1; index >= 0; index--) {
    const point = points[index];
    if (points[index + 1] && !continuous(point, points[index + 1])) break;
    const gpu = point.gpus.find(item => item.uuid === card.uuid);
    if (!gpu || point.quality === 'error' || !usableGpu(gpu) || gpu.util! > 5) break;
    if (occupied ? gpu.used_mb! < gpu.total_mb! * .1 : !idle(gpu) || jobsIssue(point, point.received_at)) break;
    if (latest.sampled_at - point.sampled_at >= (occupied ? 300_000 : 180_000)) return occupied ? '长期低负载' : '空闲候选';
  }
  return occupied ? '显存占用中' : '低负载';
}

export function eligibleCards(points: LiveSample[], now: number, rule: CardRule) {
  const cards = matchingCards(points, now, rule.minimum).filter(card => !risk(card)
    && card.name.toLowerCase().includes(rule.model.trim().toLowerCase()));
  return cards.length >= rule.count ? cards : [];
}

export class ResourceWatch {
  private hosts = new Map<string, { point: LiveSample; starts: Map<string, number>; fired: boolean }>();

  observe(point: LiveSample, now: number, rule: CardRule): boolean {
    const previous = this.hosts.get(point.host);
    if (previous && previous.point.stream === point.stream && previous.point.seq >= point.seq) return false;
    const starts = new Map<string, number>();
    const prior = previous && continuous(previous.point, point) ? previous : undefined;
    if (!jobsIssue(point, now)) {
      for (const gpu of eligibleCards([point], now, rule).filter(idle)) {
        starts.set(gpu.uuid, prior?.starts.get(gpu.uuid) ?? point.sampled_at);
      }
    }
    const fired = [...starts.values()].filter(start => point.sampled_at - start >= 180_000).length >= rule.count;
    this.hosts.set(point.host, { point, starts, fired });
    return fired && !prior?.fired;
  }
}

export class JobWatch {
  private hosts = new Map<string, { stream: string; timestamp: number; jobs: Set<string>; missing: Set<string> }>();

  observe(point: LiveSample, now: number): boolean {
    if (jobsIssue(point, now) || !point.jobs || point.jobs_sampled_at == null) return false;
    const previous = this.hosts.get(point.host);
    const timestamp = point.jobs_sampled_at;
    const jobs = new Set(point.jobs.map(job => `${job.uuid}/${job.pid}`));
    const missing = new Set<string>();
    let ended = false;
    if (previous?.stream === point.stream) {
      if (timestamp <= previous.timestamp) return false;
      for (const key of previous.jobs) if (!jobs.has(key)) missing.add(key);
      for (const key of previous.missing) if (!jobs.has(key)) ended = true;
    }
    this.hosts.set(point.host, { stream: point.stream, timestamp, jobs, missing });
    return ended;
  }
}
