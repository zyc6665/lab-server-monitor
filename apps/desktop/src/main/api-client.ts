/**
 * Cookie-aware HTTP client for the native desktop renderer.
 *
 * The renderer never talks to the central server directly: it runs on
 * `file://`, so a direct `fetch` would be cross-site and the session cookie
 * (`SameSite=Lax`) would not be attached. Instead the main process owns a small
 * cookie jar, performs the login form post and proxies every API call through
 * `ipcMain`, which also keeps the cookie out of renderer JavaScript.
 */
import { request as nodeHttpRequest, type ClientRequest, type IncomingMessage } from 'node:http';
import { Agent as HttpsAgent, request as nodeHttpsRequest } from 'node:https';
import { connect as tlsConnect, type PeerCertificate, type TLSSocket } from 'node:tls';

/** One cookie stored for the connected server. */
export interface StoredCookie {
  name: string;
  value: string;
  /** Epoch milliseconds, or `null` for a session cookie. */
  expiresAt: number | null;
}

/** Raw HTTP response returned by {@link httpRequest}. */
export interface HttpResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
  /** Final URL after redirects. */
  url: string;
}

/** Options for one HTTP request. */
export interface HttpRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  timeoutMs?: number;
  maxRedirects?: number;
  /** Stream an attachment in the main process instead of decoding it as text. */
  consume?: (response: IncomingMessage) => Promise<void>;
  /** Hard cap on the response body; oversized bodies raise {@link ApiError}. */
  maxBodyBytes?: number;
  /** Trust-on-first-use policy for self-signed HTTPS servers. */
  trust?: TlsTrust;
}

/** Raised when the transport fails or the response is unusable. */
export class ApiError extends Error {
  constructor(message: string, readonly status?: number, readonly code?: string) {
    super(message);
    this.name = 'ApiError';
  }
}

/** Certificate fields shown in the first-connection trust prompt. */
export interface PeerCertificateInfo {
  /** SHA-256 fingerprint: lowercase hex, no separators. */
  fingerprint256: string;
  subject: string;
  issuer: string;
  validFrom: string;
  validTo: string;
  subjectAltName: string;
}

/** Answer to the trust prompt. */
export type CertificateDecision = 'accept' | 'reject';

/**
 * Trust-on-first-use policy for a server whose certificate is not signed by a
 * public CA — the lab deployment ships a self-signed certificate.
 *
 * Implementations persist the accepted fingerprint per origin; every later
 * request must present that same fingerprint, so a swapped certificate (MITM
 * or a legitimate renewal) always goes back to the user.
 */
export interface TlsTrust {
  /** Fingerprint already trusted for `origin` (scheme://host:port), if any. */
  fingerprintFor(origin: string): string | null;
  /**
   * Asks the user about an unknown certificate. `previous` is the fingerprint
   * that was trusted before, when the server now presents a different one.
   */
  confirm(
    origin: string,
    info: PeerCertificateInfo,
    previous: string | null,
  ): Promise<CertificateDecision> | CertificateDecision;
}

/** TLS error codes that mean "the chain cannot be verified", not "failure". */
const CERTIFICATE_ERROR_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

/** `AA:BB:...`/`aa:bb:...` → `aabb...`, so pins compare reliably. */
export function normaliseFingerprint(value: string | null | undefined): string {
  return typeof value === 'string' ? value.replace(/[^0-9a-fA-F]/g, '').toLowerCase() : '';
}

/** Renders a stored fingerprint as colon-separated uppercase pairs. */
export function formatFingerprint(value: string): string {
  const hex = normaliseFingerprint(value).toUpperCase();
  const pairs: string[] = [];
  for (let i = 0; i + 1 < hex.length; i += 2) {
    pairs.push(hex.slice(i, i + 2));
  }
  return pairs.join(':');
}

/** True when the transport error is a certificate-verification failure. */
export function isCertificateError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && CERTIFICATE_ERROR_CODES.has(code);
}

/** Maps a node/Electron peer certificate to the fields we show the user. */
export function certificateInfo(cert: PeerCertificate): PeerCertificateInfo {
  return {
    fingerprint256: normaliseFingerprint(cert.fingerprint256),
    subject: formatDistinguishedName(cert.subject),
    issuer: formatDistinguishedName(cert.issuer),
    validFrom: cert.valid_from ?? '',
    validTo: cert.valid_to ?? '',
    subjectAltName: cert.subjectaltname ?? '',
  };
}

function formatDistinguishedName(value: PeerCertificate['subject'] | undefined): string {
  if (!value || typeof value !== 'object') {
    return '';
  }
  const row = value as Record<string, string>;
  const parts = ['CN', 'O', 'OU', 'C']
    .filter((key) => typeof row[key] === 'string' && row[key] !== '')
    .map((key) => `${key}=${row[key]}`);
  return parts.length > 0 ? parts.join(', ') : '';
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_MAX_BODY_BYTES = 20 * 1024 * 1024;

/**
 * Minimal cookie jar.
 *
 * One jar belongs to one central server, so cookies are keyed by name only —
 * the server sets a single `Path=/` session cookie. Switching servers discards
 * the jar instead of trying to partition it.
 */
export class CookieJar {
  private readonly cookies = new Map<string, StoredCookie>();

  /** Applies every `Set-Cookie` header of one response. */
  setFromResponse(headers: readonly string[], now: number = Date.now()): void {
    for (const header of headers) {
      const parsed = parseSetCookie(header, now);
      if (!parsed) continue;
      if (parsed.expiresAt !== null && parsed.expiresAt <= now) {
        this.cookies.delete(parsed.name);
        continue;
      }
      this.cookies.set(parsed.name, parsed);
    }
  }

  /** Builds the `Cookie` header value, dropping expired entries. */
  header(now: number = Date.now()): string {
    const parts: string[] = [];
    for (const [name, cookie] of this.cookies) {
      if (cookie.expiresAt !== null && cookie.expiresAt <= now) {
        this.cookies.delete(name);
        continue;
      }
      parts.push(`${name}=${cookie.value}`);
    }
    return parts.join('; ');
  }

  /** True when a cookie with `name` is currently stored. */
  has(name: string, now: number = Date.now()): boolean {
    const cookie = this.cookies.get(name);
    if (!cookie) return false;
    return cookie.expiresAt === null || cookie.expiresAt > now;
  }

  get(name: string): StoredCookie | undefined {
    const cookie = this.cookies.get(name);
    return cookie && this.has(name) ? { ...cookie } : undefined;
  }

  restore(cookie: StoredCookie): void {
    if (cookie.expiresAt !== null && cookie.expiresAt > Date.now()) this.cookies.set(cookie.name, { ...cookie });
  }

  /** Drops every cookie (logout, server switch). */
  clear(): void {
    this.cookies.clear();
  }
}

/**
 * Parses one `Set-Cookie` header.
 *
 * Returns `null` when the header is malformed; a deletion cookie (empty value
 * with `Max-Age=0` or a past `Expires`) is returned with an expiry in the past
 * so {@link CookieJar} can remove it.
 */
export function parseSetCookie(header: string, now: number = Date.now()): StoredCookie | null {
  const segments = header.split(';');
  const first = segments.shift();
  if (!first) return null;
  const eq = first.indexOf('=');
  if (eq <= 0) return null;
  const name = first.slice(0, eq).trim();
  const value = first.slice(eq + 1).trim();
  if (!name) return null;

  let expiresAt: number | null = null;
  let maxAgeSeconds: number | null = null;
  let hasExpires = false;
  for (const segment of segments) {
    const sep = segment.indexOf('=');
    const key = (sep < 0 ? segment : segment.slice(0, sep)).trim().toLowerCase();
    const raw = sep < 0 ? '' : segment.slice(sep + 1).trim();
    if (key === 'max-age') {
      const parsed = Number.parseInt(raw, 10);
      if (Number.isFinite(parsed)) maxAgeSeconds = parsed;
    } else if (key === 'expires') {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) {
        expiresAt = parsed;
        hasExpires = true;
      }
    }
  }
  if (maxAgeSeconds !== null) {
    expiresAt = now + maxAgeSeconds * 1000;
  } else if (!hasExpires && value === '') {
    // An empty session cookie with no lifetime is a deletion.
    expiresAt = now - 1;
  } else if (!hasExpires) {
    expiresAt = null;
  }
  return { name, value, expiresAt };
}

/** True when the method conventionally keeps its body across a redirect. */
function keepsBodyOnRedirect(status: number, method: string): boolean {
  if (status === 307 || status === 308) return true;
  return method !== 'POST' && method !== 'PUT' && method !== 'PATCH' && method !== 'DELETE';
}

function joinUrl(baseUrl: string, path: string): string {
  const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  return new URL(path.replace(/^\/+/, ''), base).toString();
}

/**
 * Performs one request, following redirects and keeping the cookie jar in sync.
 *
 * Every hop records `Set-Cookie` (the login response redirects to `/` and is
 * the only place the session cookie is issued). Redirects are followed with a
 * browser-like method rule so a `302` from `POST /login` becomes a `GET`.
 */
export async function httpRequest(
  baseUrl: string,
  path: string,
  jar: CookieJar,
  options: HttpRequestOptions = {},
): Promise<HttpResponse> {
  let url = joinUrl(baseUrl, path);
  let method = (options.method ?? 'GET').toUpperCase();
  let body = options.body;
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

  for (let hop = 0; ; hop += 1) {
    const cookie = jar.header();
    if (cookie) {
      headers['cookie'] = cookie;
    } else {
      delete headers['cookie'];
    }
    const response = await requestHop(url, method, body, headers, {
      timeoutMs,
      maxBodyBytes,
      trust: options.trust,
      consume: options.consume,
    });
    const setCookie = response.headers['set-cookie'];
    if (setCookie) {
      jar.setFromResponse(Array.isArray(setCookie) ? setCookie : [setCookie]);
    }
    const location = response.headers['location'];
    const isRedirect = response.status >= 300 && response.status < 400 && typeof location === 'string';
    if (!isRedirect || hop >= maxRedirects) {
      return { ...response, url };
    }
    url = new URL(location, url).toString();
    if (!keepsBodyOnRedirect(response.status, method)) {
      method = 'GET';
      body = undefined;
      delete headers['content-type'];
      delete headers['content-length'];
    }
  }
}

/**
 * Performs one hop, applying the trust-on-first-use policy for HTTPS.
 *
 * With a pinned fingerprint the request accepts the certificate and then checks
 * it against the pin after the handshake; without one, the normal verification
 * runs first and only a verification failure leads to the trust prompt.
 */
async function requestHop(
  url: string,
  method: string,
  body: string | Buffer | undefined,
  headers: Record<string, string>,
  options: { timeoutMs: number; maxBodyBytes: number; trust?: TlsTrust; consume?: HttpRequestOptions['consume'] },
): Promise<Omit<HttpResponse, 'url'>> {
  const target = new URL(url);
  const { timeoutMs, maxBodyBytes, trust } = options;
  if (target.protocol !== 'https:' || !trust) {
    return oneShot(url, method, body, headers, timeoutMs, maxBodyBytes, options.consume);
  }
  const origin = target.origin;
  const pinned = trust.fingerprintFor(origin);
  if (pinned) {
    try {
      return await oneShot(url, method, body, headers, timeoutMs, maxBodyBytes, options.consume, {
        acceptAnyCertificate: true,
        expectFingerprint: pinned,
      });
    } catch (error) {
      if ((error as ApiError | null)?.code !== 'CERT_FINGERPRINT_CHANGED') {
        throw error;
      }
      // The server presents a different certificate now: ask before continuing.
    }
  } else {
    try {
      return await oneShot(url, method, body, headers, timeoutMs, maxBodyBytes, options.consume);
    } catch (error) {
      if (!isCertificateError(error)) {
        throw error;
      }
    }
  }
  const info = await probeCertificate(target, timeoutMs);
  if (!info) {
    throw new ApiError('无法读取服务器证书，连接已中止', undefined, 'CERT_UNAVAILABLE');
  }
  const decision = await trust.confirm(origin, info, pinned);
  if (decision !== 'accept') {
    throw new ApiError('已取消：服务器证书未获信任', undefined, 'CERT_REJECTED');
  }
  return oneShot(url, method, body, headers, timeoutMs, maxBodyBytes, options.consume, {
    acceptAnyCertificate: true,
    expectFingerprint: info.fingerprint256,
  });
}

/** Opens a bare TLS connection just to read the certificate the server sends. */
function probeCertificate(target: URL, timeoutMs: number): Promise<PeerCertificateInfo | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (info: PeerCertificateInfo | null): void => {
      if (settled) return;
      settled = true;
      resolve(info);
    };
    try {
      const host = target.hostname.replace(/^\[|\]$/g, '');
      const socket = tlsConnect(
        {
          host,
          port: Number(target.port || 443),
          servername: netIsIp(host) ? undefined : host,
          rejectUnauthorized: false,
          timeout: timeoutMs,
        },
        () => {
          const cert = socket.getPeerCertificate();
          socket.end();
          finish(cert && cert.fingerprint256 ? certificateInfo(cert) : null);
        },
      );
      socket.on('error', () => finish(null));
      socket.on('timeout', () => {
        socket.destroy();
        finish(null);
      });
    } catch {
      finish(null);
    }
  });
}

function netIsIp(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':');
}

interface OneShotTlsOptions {
  acceptAnyCertificate?: boolean;
  expectFingerprint?: string;
}

function oneShot(
  url: string,
  method: string,
  body: string | Buffer | undefined,
  headers: Record<string, string>,
  timeoutMs: number,
  maxBodyBytes: number,
  consume: HttpRequestOptions['consume'],
  tlsOptions: OneShotTlsOptions = {},
): Promise<Omit<HttpResponse, 'url'>> {
  const target = new URL(url);
  type RequestFn = (
    target: URL,
    options: { method: string; headers: Record<string, string>; agent?: HttpsAgent },
    callback: (response: IncomingMessage) => void,
  ) => ClientRequest;
  const transport: RequestFn =
    target.protocol === 'https:'
      ? (nodeHttpsRequest as unknown as RequestFn)
      : (nodeHttpRequest as unknown as RequestFn);
  const agent = tlsOptions.acceptAnyCertificate
    ? new HttpsAgent({ rejectUnauthorized: false, keepAlive: false })
    : undefined;
  const payload = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  const outgoing: Record<string, string> = { ...headers };
  if (payload && outgoing['content-length'] === undefined) {
    outgoing['content-length'] = String(payload.length);
  }

  return new Promise((resolve, reject) => {
    const req = transport(
      target,
      agent ? { method, headers: outgoing, agent } : { method, headers: outgoing },
      (res: IncomingMessage) => {
        const expected = tlsOptions.expectFingerprint;
        if (expected) {
          const socket = res.socket as TLSSocket | null;
          const cert = socket?.getPeerCertificate?.();
          if (!cert || normaliseFingerprint(cert.fingerprint256) !== expected) {
            res.destroy();
            reject(new ApiError(
              '服务器证书与已信任的指纹不一致',
              undefined,
              'CERT_FINGERPRINT_CHANGED',
            ));
            return;
          }
        }
        if (consume) {
          consume(res).then(
            () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: '' }),
            error => { res.destroy(); reject(error); },
          );
          return;
        }
        const chunks: Buffer[] = [];
        let received = 0;
        res.on('data', (chunk: Buffer) => {
          received += chunk.length;
          if (received > maxBodyBytes) {
            res.destroy(new ApiError('响应过大，已中断', res.statusCode));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', (error: Error) => reject(new ApiError(String(error))));
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new ApiError('请求超时'));
    });
    req.on('error', (error: Error) => {
      const code = (error as { code?: string }).code;
      reject(error instanceof ApiError ? error : new ApiError(String(error), undefined, code));
    });
    if (payload) req.write(payload);
    req.end();
  });
}
