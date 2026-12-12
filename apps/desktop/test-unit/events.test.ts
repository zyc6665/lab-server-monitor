import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import { EventFeed, extractFrames, originOf, type FeedEvent } from '../src/main/events';

describe('extractFrames', () => {
  it('decodes event and data lines separated by blank lines', () => {
    const { frames, rest } = extractFrames(
      'retry: 5000\n\nevent: ready\ndata: {"type":"ready"}\n\nevent: alert\ndata: {"type":"alert","host":"h1"}\n\n',
    );
    expect(frames).toHaveLength(2);
    expect(frames[0]).toEqual({ event: 'ready', data: '{"type":"ready"}' });
    expect(frames[1].event).toBe('alert');
    expect(rest).toBe('');
  });

  it('keeps an incomplete trailing frame for the next chunk', () => {
    const first = extractFrames('event: task\ndata: {"type":"ta');
    expect(first.frames).toHaveLength(0);
    expect(first.rest).toBe('event: task\ndata: {"type":"ta');
    const second = extractFrames(`${first.rest}sk"}\n\n`);
    expect(second.frames).toEqual([{ event: 'task', data: '{"type":"task"}' }]);
    expect(second.rest).toBe('');
  });

  it('ignores heartbeat comments', () => {
    const { frames } = extractFrames(': ping\n\nevent: ready\ndata: {"type":"ready"}\n\n');
    expect(frames).toEqual([{ event: 'ready', data: '{"type":"ready"}' }]);
  });
});

describe('originOf', () => {
  it('normalises the server origin', () => {
    expect(originOf('https://202.119.189.234:18443/base/')).toBe('https://202.119.189.234:18443');
  });
});

describe('EventFeed', () => {
  it('opens the stream, reports state and forwards events', async () => {
    const server = createServer((req, res) => {
      expect(req.url).toBe('/api/events');
      expect(req.headers.cookie).toBe('sid=abc');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('retry: 5000\n\n');
      res.write('event: ready\ndata: {"type":"ready"}\n\n');
      setTimeout(() => {
        res.write('event: alert\ndata: {"type":"alert","host":"gpu-1","severity":"critical","title":"显存紧张"}\n\n');
      }, 20);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    const events: FeedEvent[] = [];
    const states: string[] = [];
    const feed = new EventFeed({
      baseUrl: `http://127.0.0.1:${port}`,
      cookieHeader: () => 'sid=abc',
      onEvent: (event) => events.push(event),
      onState: (state) => states.push(state),
      retryMs: 60_000,
    });
    feed.start();
    await new Promise((resolve) => setTimeout(resolve, 250));
    feed.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));

    expect(states).toContain('open');
    expect(events.some((event) => event.type === 'alert' && event['host'] === 'gpu-1')).toBe(true);
    expect(feed.currentState).toBe('offline');
  });

  it('retries when the server answers with an error status', async () => {
    let hits = 0;
    const server = createServer((_req, res) => {
      hits += 1;
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end('{"error":"too_many_event_clients"}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    const states: string[] = [];
    const feed = new EventFeed({
      baseUrl: `http://127.0.0.1:${port}`,
      cookieHeader: () => '',
      onEvent: () => undefined,
      onState: (state) => states.push(state),
      retryMs: 100,
    });
    feed.start();
    await new Promise((resolve) => setTimeout(resolve, 350));
    feed.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));

    expect(hits).toBeGreaterThan(1);
    expect(states).toContain('offline');
  });
});
