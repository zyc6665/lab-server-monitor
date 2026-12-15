import type { Response } from 'express';
import { describe, expect, it } from 'vitest';

import { EventBus } from '../../src/runtime/event-bus';

class FakeResponse {
  readonly chunks: string[] = [];
  readonly headers = new Map<string, string>();
  statusCode = 0;
  ended = false;
  private readonly listeners = new Map<string, Array<() => void>>();

  status(code: number): this {
    this.statusCode = code;
    return this;
  }

  setHeader(name: string, value: string): this {
    this.headers.set(name.toLowerCase(), value);
    return this;
  }

  flushHeaders(): void {}

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return true;
  }

  on(event: string, listener: () => void): this {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
    return this;
  }

  end(): this {
    this.ended = true;
    for (const listener of this.listeners.get('close') ?? []) listener();
    return this;
  }

  close(): void {
    for (const listener of this.listeners.get('close') ?? []) listener();
  }

  drain(): void {
    for (const listener of this.listeners.get('drain') ?? []) listener();
  }

  asResponse(): Response {
    return this as unknown as Response;
  }
}

describe('EventBus', () => {
  it.each([1, 5, 20])('fans one series out to %i clients without multiplying stored samples', count => {
    const bus = new EventBus({ heartbeatMs: 0 });
    const clients = Array.from({ length: count }, () => new FakeResponse());
    for (const client of clients) bus.subscribe(client.asResponse(), event => event);
    for (let seq = 1; seq <= 610; seq++) {
      const sample = bus.live.append('lab', { source: 'proc', quality: 'ok', interval_ms: 1000,
        sampled_at: seq * 1000, gpus: [], cpu: 5, memory: 20 }, seq * 1000);
      bus.publish({ type: 'telemetry', sample });
    }
    expect(bus.live.history('lab', 610000)).toHaveLength(600);
    for (const client of clients) expect(client.chunks.filter(chunk => chunk.includes('event: telemetry'))).toHaveLength(610);
    bus.close();
  });

  it('coalesces blocked clients by host and applies the filter when draining', () => {
    const bus = new EventBus({ heartbeatMs: 0 });
    const response = new FakeResponse();
    let allowed = true;
    bus.subscribe(response.asResponse(), event => allowed ? event : null);
    const write = response.write.bind(response);
    response.write = () => false;
    bus.publish({ type: 'task' });
    for (let seq = 1; seq <= 50; seq++) bus.publish({ type: 'telemetry', sample: { host: 'lab', seq } });
    response.write = write;
    response.drain();
    expect(response.chunks.filter(chunk => chunk.includes('event: telemetry'))).toHaveLength(1);
    expect(response.chunks.at(-1)).toContain('"seq":50');
    response.write = () => false;
    bus.publish({ type: 'task' });
    bus.publish({ type: 'telemetry', sample: { host: 'lab', seq: 51 } });
    allowed = false;
    response.write = write;
    response.drain();
    expect(response.chunks.at(-1)).toContain('"seq":50');
    bus.close();
  });

  it('recovers only the latest allowed frame per host without stalling other subscribers', () => {
    const bus = new EventBus({ heartbeatMs: 0 });
    const wall = new FakeResponse();
    const member = new FakeResponse();
    const allowed = new Set(['first', 'second', 'third']);
    bus.subscribe(wall.asResponse(), event => event);
    bus.subscribe(member.asResponse(), event => {
      const point = event.sample as { host: string } | undefined;
      return !point || allowed.has(point.host) ? event : null;
    });
    const write = member.write.bind(member);
    member.write = () => false;
    bus.publish({ type: 'task' });
    for (let seq = 1; seq <= 60; seq++) {
      for (const host of allowed) bus.publish({ type: 'telemetry', sample: { host, seq } });
    }
    allowed.delete('second');
    member.write = write;
    member.drain();
    const frames = (client: FakeResponse) => client.chunks.filter(chunk => chunk.startsWith('event: telemetry'));
    expect(frames(wall)).toHaveLength(180);
    expect(frames(member).map(chunk => JSON.parse(chunk.split('data: ')[1]).sample)).toEqual([
      { host: 'first', seq: 60 }, { host: 'third', seq: 60 },
    ]);
    bus.close();
    expect(bus.size).toBe(0);
  });

  it('sends high frequency samples only to opted-in clients and rechecks visibility', () => {
    const bus = new EventBus({ heartbeatMs: 0 });
    const old = new FakeResponse();
    const live = new FakeResponse();
    bus.subscribe(old.asResponse());
    let allowed = true;
    bus.subscribe(live.asResponse(), event => allowed ? event : null);
    bus.publish({ type: 'telemetry', sample: { host: 'first' } });
    allowed = false;
    bus.publish({ type: 'telemetry', sample: { host: 'second' } });
    expect(old.chunks.join('')).not.toContain('telemetry');
    expect(live.chunks.join('')).toContain('first');
    expect(live.chunks.join('')).not.toContain('second');
    bus.close();
  });

  it('writes SSE headers, retry and a ready event on subscribe', () => {
    const bus = new EventBus({ heartbeatMs: 0 });
    const res = new FakeResponse();
    bus.subscribe(res.asResponse());

    expect(res.statusCode).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(res.headers.get('x-accel-buffering')).toBe('no');
    expect(res.chunks.join('')).toContain('retry: 5000');
    expect(res.chunks.join('')).toContain('event: ready');
    bus.close();
  });

  it('fans out events and removes closed clients', () => {
    const bus = new EventBus({ heartbeatMs: 0 });
    const first = new FakeResponse();
    const second = new FakeResponse();
    const unsubscribe = bus.subscribe(first.asResponse());
    bus.subscribe(second.asResponse());

    bus.publish({ type: 'task', name: 'collect', status: 'started' });
    expect(first.chunks.join('')).toContain('"name":"collect"');
    expect(second.chunks.join('')).toContain('"status":"started"');

    unsubscribe();
    expect(bus.size).toBe(1);
    bus.publish({ type: 'task', name: 'prune', status: 'finished' });
    expect(first.chunks.join('')).not.toContain('"name":"prune"');
    expect(second.chunks.join('')).toContain('"name":"prune"');
    bus.close();
  });

  it('rejects new clients beyond the configured cap', () => {
    const bus = new EventBus({ heartbeatMs: 0, maxClients: 1 });
    bus.subscribe(new FakeResponse().asResponse());
    expect(bus.full).toBe(true);
    bus.close();
  });

  it('ends every stream when closed', () => {
    const bus = new EventBus({ heartbeatMs: 0 });
    const first = new FakeResponse();
    const second = new FakeResponse();
    bus.subscribe(first.asResponse());
    bus.subscribe(second.asResponse());
    bus.close();
    expect(first.ended).toBe(true);
    expect(second.ended).toBe(true);
    expect(bus.size).toBe(0);
  });
});
