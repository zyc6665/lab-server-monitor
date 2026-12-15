import { isFresh, type LiveGpu, type LiveSample } from '../telemetry';

export interface GpuSnapshot {
  name: string;
  cards: number;
  valid_cards?: number;
  inventory_at?: string | null;
  collected_at?: string | null;
  quality?: string;
  tflops: number;
  gpus?: Array<{
    index: number | null;
    name: string;
    utilization_percent: number | null;
    memory_total_mb: number | null;
    memory_used_mb: number | null;
    temperature_c: number | null;
  }>;
}

export const snapshotQuality: Record<string, string> = {
  ok: '正常', partial: '部分缺测', not_installed: '未安装采集工具', no_devices: '未检测到设备',
  execution_failed: '执行失败', parse_failed: '解析失败', offline: '离线', missing: '缺测',
};

export function ageLabel(timestamp: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (seconds < 60) return `${seconds} 秒前`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`;
  return `${Math.floor(seconds / 3600)} 小时前`;
}

function lastReading(points: LiveSample[]): LiveSample | undefined {
  const latest = points.at(-1);
  for (let index = points.length - 1; index >= 0; index--) {
    if (points[index].stream !== latest?.stream) return undefined;
    if (points[index].quality !== 'error') return points[index];
  }
  return undefined;
}

export function liveFrame(points: LiveSample[], now: number) {
  const latest = points.at(-1);
  const failed = latest?.quality === 'error';
  const reading = failed ? lastReading(points) : latest;
  const fresh = !failed && isFresh(latest, now);
  const degraded = latest && latest.interval_ms > 1000;
  const status = !latest ? '巡检快照' : failed ? '采样失败' : !fresh ? '采样过期'
    : latest.quality === 'partial' ? '部分缺测' : degraded ? '降频' : '实时';
  return { latest, reading, fresh, status, degraded };
}

export function freeMemory(gpu: Pick<LiveGpu, 'used_mb' | 'total_mb'>): number | null {
  const { used_mb, total_mb } = gpu;
  if (used_mb == null || total_mb == null || !(total_mb > 0 && used_mb >= 0 && used_mb <= total_mb)) return null;
  return total_mb - used_mb;
}

export function usableGpu(gpu: LiveGpu): boolean {
  return Number.isFinite(gpu.util) && freeMemory(gpu) !== null;
}

export function memoryPercent(gpus: LiveGpu[]): number | null {
  if (!gpus.length || gpus.some(gpu => freeMemory(gpu) === null)) return null;
  const used = gpus.reduce((sum, gpu) => sum + (gpu.used_mb ?? 0), 0);
  const total = gpus.reduce((sum, gpu) => sum + (gpu.total_mb ?? 0), 0);
  return used * 100 / total;
}

export function matchingCards(points: LiveSample[], now: number, minimumGiB: number): LiveGpu[] {
  const { fresh, reading } = liveFrame(points, now);
  if (!fresh || !reading) return [];
  return reading.gpus.filter(gpu => usableGpu(gpu) && (freeMemory(gpu) ?? -1) >= minimumGiB * 1024);
}

export interface DisplayCard extends Omit<LiveGpu, 'index' | 'uuid'> {
  index: number | null;
  uuid?: string;
  missing?: boolean;
}

export function displayCards(points: LiveSample[], snapshot?: GpuSnapshot): DisplayCard[] {
  const latest = points.at(-1);
  const snapshotCards = snapshot?.gpus ?? [];
  const cards: DisplayCard[] = [];
  if (latest) {
    const reading = lastReading(points);
    const seen = new Set<string>();
    const indices = new Set<number>();
    for (let index = points.length - 1; index >= 0; index--) {
      const point = points[index];
      if (point.stream !== latest.stream) break;
      if (point.quality === 'error') continue;
      for (const gpu of point.gpus) {
        if (seen.has(gpu.uuid) || indices.has(gpu.index)) continue;
        seen.add(gpu.uuid);
        indices.add(gpu.index);
        cards.push(point === reading ? gpu : {
          ...gpu, util: null, used_mb: null, temperature: null, missing: true,
        });
      }
      if (snapshot?.cards && cards.length >= snapshot.cards) break;
    }
  }
  for (const gpu of snapshotCards) {
    if (latest && cards.length >= snapshotCards.length) break;
    if (gpu.index != null && cards.some(card => card.index === gpu.index)) continue;
    const missing = !!latest || gpu.index === null;
    cards.push({ index: gpu.index, name: gpu.name, total_mb: gpu.memory_total_mb, missing,
      util: missing ? null : gpu.utilization_percent, used_mb: missing ? null : gpu.memory_used_mb,
      temperature: missing ? null : gpu.temperature_c });
  }
  return cards.sort((first, second) => (first.index ?? Infinity) - (second.index ?? Infinity));
}

export function timeRange(points: LiveSample[]) {
  const end = points.at(-1)?.sampled_at ?? 0;
  const start = Math.max(end - 600_000, Math.min(end - 1000, points[0]?.sampled_at ?? end));
  return { start, end };
}

export function timeTrace(points: LiveSample[], read: (point: LiveSample) => number | null | undefined) {
  const { start, end } = timeRange(points);
  let path = '';
  let area = '';
  let previous: LiveSample | undefined;
  let first = 0;
  let last = 0;
  let tip: { left: number; top: number } | null = null;
  for (const point of points) {
    const value = point.quality === 'error' ? null : read(point);
    const valid = value != null && Number.isFinite(value) && point.sampled_at >= start && point.sampled_at <= end;
    const gap = !previous || point.stream !== previous.stream || point.seq !== previous.seq + 1
      || point.sampled_at <= previous.sampled_at
      || point.sampled_at - previous.sampled_at > 1.75 * Math.max(previous.interval_ms, point.interval_ms);
    if (previous && (!valid || gap)) area += ` V100 H${first} Z`;
    if (!valid) { previous = undefined; continue; }
    last = Math.round((point.sampled_at - start) * 60000 / (end - start)) / 100;
    const top = Math.min(100, Math.max(0, 100 - value));
    if (gap) first = last;
    const segment = `${gap ? 'M' : 'L'}${last} ${top}`;
    path += segment;
    area += segment;
    tip = { left: last, top };
    previous = point;
  }
  if (previous) area += ` V100 H${first} Z`;
  return { path, area, tip };
}
