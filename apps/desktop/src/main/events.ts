/**
 * Long-lived SSE client for `GET /api/events`.
 *
 * The central server publishes advisory events (task start/finish, per-host
 * collection results, new alerts) on an authenticated stream. The renderer uses
 * them to refresh immediately instead of waiting for its poll timer. Events are
 * hints only: durable state stays in the server's tables, so a dropped stream
 * costs freshness, never correctness — the feed therefore reconnects on its own
 * with a capped backoff and reports its state to the caller.
 */
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';

import { normaliseFingerprint } from './api-client';

/** Connection state surfaced to the renderer's title bar. */
export type EventFeedState = 'connecting' | 'open' | 'offline';

/** One decoded server event. */
export interface FeedEvent {
  type: string;
  [key: string]: unknown;
}

/** One decoded SSE frame. */
export interface SseFrame {
  event: string | null;
  data: string;
}

/**
 * Splits complete SSE frames off a growing buffer.
 *
 * Returns the frames found and the trailing partial frame, which the caller
 * keeps for the next chunk. Blank-line separated, as the server writes them.
 */
export function extractFrames(buffer: string): { frames: SseFrame[]; rest: string } {
  const frames: SseFrame[] = [];
  let rest = buffer;
  for (;;) {
    const boundary = rest.indexOf('\n\n');
    if (boundary < 0) break;
    const raw = rest.slice(0, boundary);
    rest = rest.slice(boundary + 2);
    let event: string | null = null;
    const data: string[] = [];
    for (const line of raw.split('\n')) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
    }
    if (event === null && data.length === 0) continue;
    frames.push({ event, data: data.join('\n') });
  }
  return { frames, rest };
}

/** Options for {@link EventFeed}. */
export interface EventFeedOptions {
  live?: 'self' | 'all';
  /** Server origin, e.g. `https://202.119.189.234:18443`. */
  baseUrl: string;
  /** Builds the `Cookie` header from the session jar at call time. */
  cookieHeader: () => string;
  /** Pinned SHA-256 fingerprint for this origin, when the user confirmed one. */
  fingerprint?: string | null;
  onEvent: (event: FeedEvent) => void;
  onState: (state: EventFeedState) => void;
  /** First reconnect delay; doubles up to `maxRetryMs`. Defaults to 3 s / 30 s. */
  retryMs?: number;
  maxRetryMs?: number;
  /** A silent stream longer than this is treated as dead. Defaults to 90 s. */
  idleMs?: number;
}

/** Origin (`scheme://host:port`) of a server URL. */
export function originOf(baseUrl: string): string {
  return new URL(baseUrl).origin;
}

/** One SSE connection with automatic reconnection. */
export class EventFeed {
  private request: ReturnType<typeof httpRequest> | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private retryDelay: number;
  private stopped = false;
  private state: EventFeedState = 'connecting';

  constructor(private readonly options: EventFeedOptions) {
    this.retryDelay = Math.max(100, options.retryMs ?? 3_000);
  }

  /** Current connection state. */
  get currentState(): EventFeedState {
    return this.state;
  }

  /** Opens the stream and keeps it open until {@link stop}. */
  start(): void {
    this.stopped = false;
    this.open();
  }

  /** Closes the stream and cancels any pending reconnect. */
  stop(): void {
    this.stopped = true;
    this.clearTimers();
    this.dropRequest();
    this.setState('offline');
  }

  private setState(next: EventFeedState): void {
    if (this.state === next) return;
    this.state = next;
    try {
      this.options.onState(next);
    } catch {
      // A broken listener must not stop reconnection.
    }
  }

  private clearTimers(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.retryTimer = null;
    this.idleTimer = null;
  }

  private dropRequest(): void {
    const request = this.request;
    this.request = null;
    if (!request) return;
    try {
      request.destroy();
    } catch {
      // already gone
    }
  }

  private open(): void {
    if (this.stopped) return;
    const url = new URL(this.options.live === 'self' ? '/api/my/events' : '/api/events', this.options.baseUrl);
    if (this.options.live) url.searchParams.set('live', '1');
    const secure = url.protocol === 'https:';
    const expected = this.options.fingerprint
      ? normaliseFingerprint(this.options.fingerprint)
      : null;
    const headers: Record<string, string> = {
      accept: 'text/event-stream',
      'cache-control': 'no-cache',
    };
    const cookie = this.options.cookieHeader();
    if (cookie !== '') headers.cookie = cookie;

    this.setState('connecting');
    let request;
    try {
      const factory = secure ? httpsRequest : httpRequest;
      request = factory(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port || (secure ? 443 : 80),
          path: `${url.pathname}${url.search}`,
          method: 'GET',
          headers,
          // With a pin we accept any certificate here and verify the
          // fingerprint ourselves; without one, the default trust store applies
          // and an unknown certificate simply fails (the interactive prompt is
          // handled by the regular request path).
          ...(secure && expected ? { rejectUnauthorized: false } : {}),
        },
        (response) => this.onResponse(response, expected),
      );
    } catch {
      this.scheduleRetry();
      return;
    }
    this.request = request;
    request.on('error', () => this.scheduleRetry());
    request.on('close', () => {
      if (this.request === request) this.scheduleRetry();
    });
    request.end();
  }

  private onResponse(response: IncomingMessage, expected: string | null): void {
    if (this.stopped) {
      response.destroy();
      return;
    }
    if (response.statusCode !== 200) {
      response.resume();
      this.scheduleRetry();
      return;
    }
    if (expected) {
      const socket = response.socket as import('node:tls').TLSSocket;
      const info = socket.getPeerCertificate?.();
      const actual = info?.fingerprint256 ? normaliseFingerprint(info.fingerprint256) : null;
      if (!actual || actual !== expected) {
        // The certificate changed under a pin: refuse the stream, the regular
        // request path will ask the user about the new certificate.
        response.destroy();
        this.scheduleRetry();
        return;
      }
    }

    this.retryDelay = Math.max(100, this.options.retryMs ?? 3_000);
    this.setState('open');
    this.touchIdle();

    let buffer = '';
    response.setEncoding('utf8');
    response.on('data', (chunk: string) => {
      this.touchIdle();
      buffer += chunk;
      const { frames, rest } = extractFrames(buffer);
      buffer = rest;
      for (const frame of frames) {
        if (frame.data === '') continue;
        let payload: unknown;
        try {
          payload = JSON.parse(frame.data);
        } catch {
          continue;
        }
        if (!payload || typeof payload !== 'object') continue;
        const event = { ...(payload as Record<string, unknown>) } as FeedEvent;
        if (typeof event.type !== 'string') event.type = frame.event ?? 'event';
        if (event.type === 'ready') {
          this.setState('open');
          continue;
        }
        try {
          this.options.onEvent(event);
        } catch {
          // A broken listener must not stop the stream.
        }
      }
    });
    response.on('end', () => this.scheduleRetry());
    response.on('error', () => this.scheduleRetry());
  }

  private touchIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const idleMs = this.options.idleMs ?? 90_000;
    this.idleTimer = setTimeout(() => {
      // Half-open socket: the server pings every 25 s, so silence means the
      // connection is dead even though no error fired.
      this.dropRequest();
      this.scheduleRetry();
    }, idleMs);
    this.idleTimer.unref?.();
  }

  private scheduleRetry(): void {
    if (this.stopped) return;
    this.clearTimers();
    this.dropRequest();
    this.setState('offline');
    const delay = this.retryDelay;
    this.retryDelay = Math.min(this.options.maxRetryMs ?? 30_000, delay * 2);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.open();
    }, delay);
    this.retryTimer.unref?.();
  }
}
