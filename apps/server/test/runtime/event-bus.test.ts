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

  asResponse(): Response {
    return this as unknown as Response;
  }
}

describe('EventBus', () => {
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
