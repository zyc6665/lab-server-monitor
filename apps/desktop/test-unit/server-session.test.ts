/** Login, identity and CSRF behaviour of the main-process session. */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';

import { ServerSession, extractErrorText, extractJsonError, loginErrorMessage } from '../src/main/server-session';

const servers: Server[] = [];

async function fakeServer(): Promise<{ baseUrl: string; state: { csrf: string[] } }> {
  const state = { csrf: [] as string[] };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      if (req.method === 'GET' && req.url === '/api/version') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"name":"servermonitor","version":"0.11.0","api_only":true}');
        return;
      }
      if (req.method === 'POST' && req.url === '/api/auth/login') {
        if (body.includes('"right"')) {
          res.writeHead(200, {
            'content-type': 'application/json',
            'set-cookie': 'session=s1; Path=/; HttpOnly',
          });
          res.end('{"ok":true}');
          return;
        }
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end('{"error":"invalid_credentials","message":"用户名或密码错误"}');
        return;
      }
      if (req.method === 'POST' && req.url === '/api/auth/logout') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      if (req.method === 'GET' && req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html>dashboard</html>');
        return;
      }
      if (req.url === '/api/auth/me') {
        if ((req.headers.cookie ?? '').includes('session=s1')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            logged_in: true,
            username: 'admin',
            role: 'admin',
            scope: 'all',
            member_id: null,
            view_mode: 'admin',
            csrf_token: 'csrf-1',
          }));
          return;
        }
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end('{"error":"unauthorized"}');
        return;
      }
      if (req.method === 'POST' && req.url === '/api/alerts/7/ack') {
        state.csrf.push(String(req.headers['x-csrf-token'] ?? ''));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":"not_found"}');
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${address.port}`, state };
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

describe('loginErrorMessage', () => {
  it('maps statuses to messages and prefers JSON or rendered error text', () => {
    expect(loginErrorMessage(0, '')).toContain('无法连接');
    expect(loginErrorMessage(429, '')).toContain('过于频繁');
    expect(loginErrorMessage(428, '{"error":"setup_required"}')).toContain('尚未初始化');
    expect(loginErrorMessage(401, '{"error":"invalid_credentials","message":"账号已停用"}')).toBe('账号已停用');
    expect(loginErrorMessage(401, '<p class="error">账号已停用</p>')).toBe('账号已停用');
    expect(loginErrorMessage(500, '')).toContain('HTTP 500');
  });
});

describe('extractJsonError / extractErrorText', () => {
  it('reads JSON messages and strips legacy HTML error markup', () => {
    expect(extractJsonError('{"message":"用户名或密码错误"}')).toBe('用户名或密码错误');
    expect(extractJsonError('not json')).toBeNull();
    expect(extractErrorText('<p class="error">用户名或密码错误</p>')).toBe('用户名或密码错误');
    expect(extractErrorText('<p>ok</p>')).toBeNull();
  });
});

describe('ServerSession', () => {
  it('logs in, resolves the identity and sends the CSRF token on writes', async () => {
    const { baseUrl, state } = await fakeServer();
    const session = new ServerSession(baseUrl);
    expect(await session.identity()).toBeNull();

    const outcome = await session.login('admin', 'right');
    expect(outcome.ok).toBe(true);
    expect(outcome.identity?.role).toBe('admin');

    const result = await session.api('/api/alerts/7/ack', { method: 'POST' });
    expect(result.status).toBe(200);
    expect(state.csrf).toEqual(['csrf-1']);
  });

  it('reports the server message when the password is wrong', async () => {
    const { baseUrl } = await fakeServer();
    const session = new ServerSession(baseUrl);
    const outcome = await session.login('admin', 'wrong');
    expect(outcome).toEqual({ ok: false, error: '用户名或密码错误' });
    expect(await session.identity()).toBeNull();
  });

  it('forgets cookies when pointed at another server', async () => {
    const { baseUrl } = await fakeServer();
    const session = new ServerSession(baseUrl);
    expect((await session.login('admin', 'right')).ok).toBe(true);
    session.setServerUrl(baseUrl);
    expect(await session.identity()).toBeNull();
  });

  it('turns a transport failure into a network_error result', async () => {
    const session = new ServerSession('http://127.0.0.1:1');
    const result = await session.api('/api/overview');
    expect(result.status).toBe(0);
    expect((result.json as { error: string }).error).toBe('network_error');
  });
});
