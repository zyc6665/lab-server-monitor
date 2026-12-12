/**
 * Transport tests: cookie handling and the redirect hop that carries the
 * session cookie out of the `POST /login` response.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

import { CookieJar, httpRequest, parseSetCookie } from '../src/main/api-client';

const servers: Server[] = [];

async function serve(
  handler: Parameters<typeof createServer>[1],
): Promise<{ baseUrl: string; server: Server }> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${address.port}`, server };
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

describe('parseSetCookie', () => {
  it('reads value, Max-Age and Expires', () => {
    const now = Date.parse('2026-01-01T00:00:00Z');
    expect(parseSetCookie('sid=abc; Path=/; HttpOnly; SameSite=Lax', now)).toEqual({
      name: 'sid',
      value: 'abc',
      expiresAt: null,
    });
    expect(parseSetCookie('sid=abc; Max-Age=60', now)?.expiresAt).toBe(now + 60_000);
    expect(parseSetCookie('sid=abc; Expires=Wed, 01 Jan 2026 00:01:00 GMT', now)?.expiresAt)
      .toBe(Date.parse('2026-01-01T00:01:00Z'));
  });

  it('rejects malformed headers and marks deletions', () => {
    expect(parseSetCookie('no-equals-sign')).toBeNull();
    const now = 1_000;
    const deletion = parseSetCookie('sid=; Max-Age=0', now);
    expect(deletion?.expiresAt).toBe(now);
  });
});

describe('CookieJar', () => {
  it('stores, renders and drops cookies', () => {
    const jar = new CookieJar();
    const now = 10_000;
    jar.setFromResponse(['a=1; Path=/', 'b=2; Max-Age=0'], now);
    expect(jar.header(now)).toBe('a=1');
    expect(jar.has('a', now)).toBe(true);
    expect(jar.has('b', now)).toBe(false);
    jar.clear();
    expect(jar.header(now)).toBe('');
  });

  it('expires cookies once their lifetime passes', () => {
    const jar = new CookieJar();
    jar.setFromResponse(['a=1; Max-Age=1'], 1_000);
    expect(jar.header(1_500)).toBe('a=1');
    expect(jar.header(2_500)).toBe('');
    expect(jar.has('a', 2_500)).toBe(false);
  });
});

describe('httpRequest', () => {
  it('records Set-Cookie and follows the login redirect as a GET', async () => {
    const methods: string[] = [];
    const { baseUrl } = await serve((req, res) => {
      methods.push(`${req.method} ${req.url}`);
      if (req.method === 'POST' && req.url === '/login') {
        res.writeHead(302, { location: '/', 'set-cookie': 'session=xyz; Path=/; HttpOnly' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<h1>ok</h1>');
    });
    const jar = new CookieJar();
    const response = await httpRequest(baseUrl, '/login', jar, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'username=admin&secret=x',
    });
    expect(response.status).toBe(200);
    expect(methods).toEqual(['POST /login', 'GET /']);
    expect(jar.header()).toBe('session=xyz');
  });

  it('attaches stored cookies and reports the final URL', async () => {
    let seen = '';
    const { baseUrl } = await serve((req, res) => {
      seen = req.headers.cookie ?? '';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    const jar = new CookieJar();
    jar.setFromResponse(['session=xyz; Path=/']);
    const response = await httpRequest(baseUrl, '/api/overview', jar);
    expect(seen).toBe('session=xyz');
    expect(response.url).toBe(`${baseUrl}/api/overview`);
    expect(response.text).toBe('{"ok":true}');
  });
});
