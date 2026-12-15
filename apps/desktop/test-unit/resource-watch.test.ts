import { expect, it } from 'vitest';
import { classifyCard, eligibleCards, JobWatch, ResourceWatch, quietHours } from '../src/renderer/views/resource-watch';
import type { LiveSample } from '../src/renderer/telemetry';

const card = { index: 0, uuid: '1', name: 'A100', busy: false, used_mb: 1024, total_mb: 81920, util: 0, temperature: 35 };
const points: LiveSample[] = Array.from({ length: 181 }, (_, index) => ({ host: 'lab', seq: index + 1,
  stream: 'live', sampled_at: index * 1000, received_at: index * 1000, interval_ms: 1000, cpu: 0,
  memory: 10, quality: 'ok', source: 'nvml', gpus: [card], jobs_quality: 'ok', jobs: [],
}));

it('requires two separate successful job observations and ignores outages and repeats', () => {
  const watch = new JobWatch();
  const job = { uuid: '1', pid: 50, user: 'alice', used_mb: 2000 };
  expect(watch.observe({ ...points[0], jobs: [job], jobs_sampled_at: 0 }, 0)).toBe(false);
  expect(watch.observe({ ...points[10], jobs_quality: 'error', jobs_sampled_at: 10000 }, 10000)).toBe(false);
  expect(watch.observe({ ...points[20], jobs_sampled_at: 20000 }, 20000)).toBe(false);
  expect(watch.observe({ ...points[21], jobs_sampled_at: 20000 }, 21000)).toBe(false);
  expect(watch.observe({ ...points[30], jobs_sampled_at: 30000 }, 30000)).toBe(true);
  expect(watch.observe({ ...points[40], jobs_sampled_at: 40000 }, 40000)).toBe(false);
});

it('never recommends occupied, unknown, stale or interrupted cards as idle', () => {
  expect(classifyCard(points, card, 180000)).toBe('空闲候选');
  expect(classifyCard(points, { ...card, used_mb: 37000 }, 180000)).toBe('显存占用中');
  expect(classifyCard(points, { ...card, busy: undefined }, 180000)).not.toBe('空闲候选');
  expect(classifyCard(points.slice(1), card, 180000)).not.toBe('空闲候选');
  expect(classifyCard(points, card, 184000)).toBe('状态未知');
  expect(classifyCard(points, { ...card, temperature: 91 }, 180000)).toBe('硬件风险');
  expect(eligibleCards(points, 180000, { model: 'a100', count: 2, minimum: 60 })).toHaveLength(0);
});

it('requires a continuous three-minute window and rearms only on real changes', () => {
  const watch = new ResourceWatch();
  const rule = { model: 'a100', count: 1, minimum: 60 };
  for (const point of points.slice(0, -1)) expect(watch.observe(point, point.received_at, rule)).toBe(false);
  expect(watch.observe(points.at(-1)!, 180000, rule)).toBe(true);
  expect(watch.observe(points.at(-1)!, 180000, rule)).toBe(false);
  const gap = new ResourceWatch();
  gap.observe(points[0], 0, rule);
  expect(gap.observe(points.at(-1)!, 180000, rule)).toBe(false);
  expect(quietHours(23, 22, 8)).toBe(true);
  expect(quietHours(8, 22, 8)).toBe(false);
});
