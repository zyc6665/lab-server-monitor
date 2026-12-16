import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HostConfig } from '../../src/config/config';
import { EventBus } from '../../src/runtime/event-bus';
import { collectLive, expectedGpuCount } from '../../src/runtime/live-collector';
import { ContainerCatalog } from '../../src/runtime/container-catalog';
import { openDatabase } from '../../src/storage/db';
import { initSchema } from '../../src/storage/schema';

const host = { name: 'lab', host: 'lab', auth: { type: 'key' } } as HostConfig;
const line = JSON.stringify({ sampled_at: 1, cpu: 13, memory: 20, source: 'proc', gpus: [] }) + '\n';

function setup() {
  vi.useFakeTimers();
  const bus = new EventBus();
  const config = { servers: [host] };
  const channels: EventEmitter[] = [];
  const close = vi.fn();
  const openStream = vi.fn(async () => {
    const channel = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), close: vi.fn() });
    channels.push(channel);
    return channel;
  });
  const stop = collectLive(config, bus, () => ({ openStream, close }), { interval: 1 });
  return { bus, config, channels, close, openStream, stop };
}

afterEach(() => vi.useRealTimers());

describe('live collector', () => {
  it('uses a successful GPU snapshot before inventory and retains the baseline on collection failure', () => {
    const db = openDatabase(':memory:');
    initSchema(db);
    db.prepare(`INSERT INTO host_latest_snapshot(host_name, collected_at, success, raw_json) VALUES ('lab', '2026-12-15', 1, ?)`)
      .run(JSON.stringify({ metrics: { gpu_summary: [{}, {}] } }));
    expect(expectedGpuCount(db, 'lab')).toBe(2);
    db.prepare('UPDATE host_latest_snapshot SET success = 0').run();
    expect(expectedGpuCount(db, 'lab')).toBeUndefined();
    db.close();
  });

  it('handles split frames, reconnects once, and purges detached hosts', async () => {
    const { bus, config, channels, openStream, stop } = setup();
    await vi.advanceTimersByTimeAsync(1000);
    channels[0].emit('data', Buffer.from(line.slice(0, 4)));
    channels[0].emit('data', Buffer.from(line.slice(4) + line));
    expect(bus.live.latest()[0]).toMatchObject({ host: 'lab', seq: 2, cpu: 13 });
    channels[0].emit('close');
    await vi.advanceTimersByTimeAsync(6500);
    expect(openStream).toHaveBeenCalledTimes(2);
    channels[0].emit('data', Buffer.from(line));
    expect(bus.live.latest()[0].seq).toBe(2);
    config.servers = [];
    await vi.advanceTimersByTimeAsync(2000);
    expect(bus.live.latest()).toEqual([]);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops a silent channel and never reopens after shutdown', async () => {
    const { openStream, close, stop } = setup();
    await vi.advanceTimersByTimeAsync(31000);
    expect(close).toHaveBeenCalled();
    stop();
    const calls = openStream.mock.calls.length;
    await vi.advanceTimersByTimeAsync(90000);
    expect(openStream).toHaveBeenCalledTimes(calls);
  });

  it('feeds low-frequency container snapshots into the catalog without storing them on samples', async () => {
    vi.useFakeTimers();
    const bus = new EventBus();
    const config = { servers: [host] };
    const catalog = new ContainerCatalog();
    const channel = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), close: vi.fn() });
    const openStream = vi.fn(async () => channel);
    const stop = collectLive(config, bus, () => ({ openStream, close: vi.fn() }), { interval: 1, catalog });
    await vi.advanceTimersByTimeAsync(1000);
    const id = 'a'.repeat(64);
    const frame = (at: number, quality: string, containers: object[]) => Buffer.from(JSON.stringify({
      sampled_at: at, cpu: 10, memory: 20, source: 'proc', gpus: [],
      containers: { instance: 'inst', sampled_at: at, quality, containers },
    }) + '\n');
    channel.emit('data', frame(1, 'ok', [{ id, name: 'web' }]));
    expect(catalog.get('lab')).toMatchObject({ instance: 'inst', quality: 'ok' });
    expect(catalog.get('lab')!.containers[0]).toEqual({ id, name: 'web' });
    expect((bus.live.latest()[0] as unknown as { containers?: unknown }).containers).toBeUndefined();
    // A failed docker query keeps the last known list but downgrades quality.
    channel.emit('data', frame(2, 'error', []));
    expect(catalog.get('lab')).toMatchObject({ quality: 'error', containers: [{ id, name: 'web' }] });
    stop();
    vi.useRealTimers();
  });
});
