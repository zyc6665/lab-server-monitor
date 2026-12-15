/**
 * In-process server event bus for the authenticated SSE stream.
 *
 * The scheduler and collection cycle publish small JSON events here; the
 * `/api/events` route subscribes each client. This is deliberately in-memory:
 * the product is a single-process server and events are hints, not durable
 * records (task runs and alerts stay in SQLite).
 */
import type { Response } from 'express';
import { LiveWindow } from './telemetry';

/** One event written to every SSE subscriber. */
export interface ServerEvent {
  type: 'ready' | 'task' | 'collection' | 'alert' | 'event' | 'telemetry';
  [key: string]: unknown;
}

/** Minimal publisher interface used by the scheduler and wiring. */
export interface EventBusLike {
  live?: LiveWindow;
  publish(event: ServerEvent): void;
}

/** Options for {@link EventBus}. */
export interface EventBusOptions {
  /** Heartbeat interval; `0` disables heartbeats. Defaults to 25 s. */
  heartbeatMs?: number;
  /** Maximum concurrent clients. Defaults to 100. */
  maxClients?: number;
}

interface Client {
  res: Response;
  cleanup: () => void;
  filter?: (event: ServerEvent) => ServerEvent | null;
  blocked: boolean;
  pending: Map<string, ServerEvent>;
}

/**
 * Fan-out hub for SSE clients.
 *
 * A client is removed on response close or on the first failed write. The
 * heartbeat is `unref()`-ed and only exists while at least one client is
 * connected, so an idle server never keeps the process alive.
 */
export class EventBus {
  readonly live = new LiveWindow();
  private readonly clients = new Map<number, Client>();
  private readonly maxClients: number;
  private readonly heartbeatMs: number;
  private nextId = 1;
  private heartbeat: NodeJS.Timeout | null = null;

  constructor(options: EventBusOptions = {}) {
    this.maxClients = Math.max(1, Math.trunc(options.maxClients ?? 100));
    this.heartbeatMs = Math.max(0, Math.trunc(options.heartbeatMs ?? 25_000));
  }

  /** Number of connected clients (used by tests and diagnostics). */
  get size(): number {
    return this.clients.size;
  }

  /** True when a new subscriber would exceed {@link maxClients}. */
  get full(): boolean {
    return this.clients.size >= this.maxClients;
  }

  /**
   * Subscribe one Express response.
   *
   * The caller must have already passed authentication; this method only writes
   * SSE headers and the initial `ready` event. The returned function is
   * idempotent and also wired to the response's `close` event.
   */
  subscribe(res: Response, filter?: Client['filter']): () => void {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const id = this.nextId++;
    let closed = false;
    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      this.clients.delete(id);
      if (this.clients.size === 0) {
        this.stopHeartbeat();
      }
    };
    const client: Client = { res, cleanup, filter, blocked: false, pending: new Map() };
    this.clients.set(id, client);
    res.on?.('drain', () => {
      client.blocked = false;
      for (const [key, event] of client.pending) {
        if (closed || client.blocked) break;
        client.pending.delete(key);
        this.send(client, event);
      }
    });
    this.startHeartbeat();
    res.on?.('close', cleanup);
    res.write('retry: 5000\n\n');
    res.write('event: ready\ndata: {"type":"ready"}\n\n');
    return cleanup;
  }

  /** Publish one event to every connected client. */
  publish(event: ServerEvent): void {
    if (this.clients.size === 0) return;
    for (const client of this.clients.values()) this.send(client, event);
  }

  private send(client: Client, event: ServerEvent): void {
    if (!client.filter && event.type === 'telemetry') return;
    try {
      if (client.blocked) {
        const host = (event.sample as { host?: string } | undefined)?.host ?? '';
        client.pending.set(`${event.type}:${host}`, event);
        if (client.pending.size > 256) throw new Error('Slow event subscriber');
        return;
      }
      const output = client.filter ? client.filter(event) : event;
      if (output) client.blocked = !client.res.write(`event: ${output.type}\ndata: ${JSON.stringify(output)}\n\n`);
    } catch {
      client.cleanup();
      client.res.end();
    }
  }

  /** End every stream and stop the heartbeat. Idempotent. */
  close(): void {
    this.stopHeartbeat();
    const clients = [...this.clients.values()];
    this.clients.clear();
    for (const client of clients) {
      try {
        client.res.end();
      } catch {
        // already closed
      }
    }
  }

  private startHeartbeat(): void {
    if (this.heartbeat !== null || this.heartbeatMs <= 0) return;
    this.heartbeat = setInterval(() => {
      for (const client of this.clients.values()) {
        try {
          if (!client.blocked) client.res.write(': ping\n\n');
        } catch {
          client.cleanup();
        }
      }
    }, this.heartbeatMs);
    this.heartbeat.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeat !== null) {
      clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
  }
}

/** Create an event bus (factory for composition roots and tests). */
export function createEventBus(options: EventBusOptions = {}): EventBus {
  return new EventBus(options);
}
