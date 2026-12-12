/**
 * Trust-on-first-use over real TLS: a self-signed server is only reached after
 * the user accepts its certificate, and every later request is pinned to that
 * exact fingerprint.
 */
import { readFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer, type Server as HttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  ApiError,
  CookieJar,
  httpRequest,
  type CertificateDecision,
  type PeerCertificateInfo,
  type TlsTrust,
} from '../src/main/api-client';

const KEY = readFileSync(path.join(__dirname, 'fixtures', 'self-signed.key'));
const CRT = readFileSync(path.join(__dirname, 'fixtures', 'self-signed.crt'));

const servers: Array<HttpsServer | HttpServer> = [];

async function serveSelfSigned(): Promise<{ baseUrl: string; hits: () => number }> {
  let hits = 0;
  const server = createServer({ key: KEY, cert: CRT }, (_req, res) => {
    hits += 1;
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('pong');
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return { baseUrl: `https://127.0.0.1:${address.port}`, hits: () => hits };
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) => new Promise<void>((resolve) => server.close(() => resolve())),
    ),
  );
});

/** Trust policy that remembers one fingerprint in memory. */
function memoryTrust(
  initial: string | null,
  decide: (info: PeerCertificateInfo, previous: string | null) => CertificateDecision,
): TlsTrust & { calls: Array<{ info: PeerCertificateInfo; previous: string | null }>; pinned: string | null } {
  const state: {
    calls: Array<{ info: PeerCertificateInfo; previous: string | null }>;
    pinned: string | null;
  } = { calls: [], pinned: initial };
  return {
    get calls() {
      return state.calls;
    },
    get pinned() {
      return state.pinned;
    },
    fingerprintFor: () => state.pinned,
    confirm: (origin, info, previous) => {
      state.calls.push({ info, previous });
      const decision = decide(info, previous);
      if (decision === 'accept') {
        state.pinned = info.fingerprint256;
      }
      return decision;
    },
  };
}

describe('httpRequest over a self-signed HTTPS server', () => {
  it('prompts once, then pins the fingerprint for later requests', async () => {
    const { baseUrl, hits } = await serveSelfSigned();
    const trust = memoryTrust(null, () => 'accept');

    const first = await httpRequest(baseUrl, '/healthz', new CookieJar(), { trust, timeoutMs: 5_000 });
    expect(first.status).toBe(200);
    expect(first.text).toBe('pong');
    expect(trust.calls).toHaveLength(1);
    expect(trust.calls[0]?.previous).toBeNull();
    expect(trust.calls[0]?.info.fingerprint256).toHaveLength(64);
    expect(trust.calls[0]?.info.subject).toContain('CN=127.0.0.1');

    const second = await httpRequest(baseUrl, '/healthz', new CookieJar(), { trust, timeoutMs: 5_000 });
    expect(second.status).toBe(200);
    expect(trust.calls).toHaveLength(1);
    expect(hits()).toBe(2);
  });

  it('aborts without touching the server when the user rejects the certificate', async () => {
    const { baseUrl, hits } = await serveSelfSigned();
    const trust = memoryTrust(null, () => 'reject');

    await expect(
      httpRequest(baseUrl, '/healthz', new CookieJar(), { trust, timeoutMs: 5_000 }),
    ).rejects.toMatchObject({ code: 'CERT_REJECTED' });
    expect(trust.calls).toHaveLength(1);
    expect(hits()).toBe(0);
  });

  it('re-prompts with the previous fingerprint when the pinned certificate changed', async () => {
    const { baseUrl } = await serveSelfSigned();
    const stale = 'ab'.repeat(32);
    const trust = memoryTrust(stale, (_info, previous) => {
      expect(previous).toBe(stale);
      return 'reject';
    });

    await expect(
      httpRequest(baseUrl, '/healthz', new CookieJar(), { trust, timeoutMs: 5_000 }),
    ).rejects.toBeInstanceOf(ApiError);
    expect(trust.calls).toHaveLength(1);
    expect(trust.pinned).toBe(stale);
  });

  it('accepts a changed certificate when the user confirms, replacing the pin', async () => {
    const { baseUrl } = await serveSelfSigned();
    const stale = 'ab'.repeat(32);
    const trust = memoryTrust(stale, () => 'accept');

    const response = await httpRequest(baseUrl, '/healthz', new CookieJar(), { trust, timeoutMs: 5_000 });
    expect(response.status).toBe(200);
    expect(trust.calls).toHaveLength(1);
    expect(trust.pinned).not.toBe(stale);
    expect(trust.pinned).toHaveLength(64);
  });

  it('does not intercept plain HTTP', async () => {
    const server = createHttpServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const trust = memoryTrust(null, () => 'reject');
    const response = await httpRequest(`http://127.0.0.1:${port}`, '/healthz', new CookieJar(), { trust });
    expect(response.status).toBe(200);
    expect(trust.calls).toHaveLength(0);
  });
});
