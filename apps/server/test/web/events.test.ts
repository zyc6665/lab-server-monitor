import type { AddressInfo } from 'node:net';
import { get } from 'node:http';
import type { Server } from 'node:http';

import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';

import { EventBus } from '../../src/runtime/event-bus';
import { registerEventsRoutes } from '../../src/web/routes/events';

let server: Server | null = null;

afterEach(async () => {
  if (server !== null) {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = null;
  }
});

function appWith(bus: EventBus) {
  const app = express();
  registerEventsRoutes(app, { bus });
  return app;
}

function stream(app: express.Express): Promise<{ status: number; contentType: string; first: string; close: () => void }> {
  return new Promise((resolve, reject) => {
    server = app.listen(0, '127.0.0.1', () => {
      const address = server?.address() as AddressInfo;
      const req = get(
        { host: '127.0.0.1', port: address.port, path: '/api/events' },
        (res) => {
          const chunks: string[] = [];
          const close = (): void => {
            req.destroy();
          };
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => {
            chunks.push(chunk);
            if (chunks.join('').includes('event: ready')) {
              resolve({
                status: res.statusCode ?? 0,
                contentType: String(res.headers['content-type'] ?? ''),
                first: chunks.join(''),
                close,
              });
            }
          });
          res.on('error', reject);
        },
      );
      req.on('error', (error) => {
        // A destroy after the first event is expected by the caller.
        if (!String(error.message).includes('socket hang up')) reject(error);
      });
    });
  });
}

describe('GET /api/events', () => {
  it('opens an SSE stream and removes the client after disconnect', async () => {
    const bus = new EventBus({ heartbeatMs: 0 });
    const streamed = await stream(appWith(bus));
    expect(streamed.status).toBe(200);
    expect(streamed.contentType).toContain('text/event-stream');
    expect(streamed.first).toContain('retry: 5000');
    expect(streamed.first).toContain('event: ready');
    expect(bus.size).toBe(1);
    streamed.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(bus.size).toBe(0);
    bus.close();
  });

  it('returns 503 when the client cap is reached', async () => {
    const bus = new EventBus({ heartbeatMs: 0, maxClients: 1 });
    // Hold the only slot with a fake subscriber.
    const fake: Record<string, unknown> = {};
    fake['status'] = () => fake;
    fake['setHeader'] = () => fake;
    fake['flushHeaders'] = () => undefined;
    fake['on'] = () => fake;
    fake['write'] = () => true;
    fake['end'] = () => undefined;
    bus.subscribe(fake as never);
    const res = await request(appWith(bus)).get('/api/events');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ error: 'too_many_event_clients' });
    bus.close();
  });
});
