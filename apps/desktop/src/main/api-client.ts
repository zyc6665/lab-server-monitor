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
import { request as nodeHttpsRequest } from 'node:https';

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
  /** Hard cap on the response body; oversized bodies raise {@link ApiError}. */
  maxBodyBytes?: number;
}

/** Raised when the transport fails or the response is unusable. */
export class ApiError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = 'ApiError';
  }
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
    const response = await oneShot(url, method, body, headers, timeoutMs, maxBodyBytes);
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

function oneShot(
  url: string,
  method: string,
  body: string | Buffer | undefined,
  headers: Record<string, string>,
  timeoutMs: number,
  maxBodyBytes: number,
): Promise<Omit<HttpResponse, 'url'>> {
  const target = new URL(url);
  type RequestFn = (
    target: URL,
    options: { method: string; headers: Record<string, string> },
    callback: (response: IncomingMessage) => void,
  ) => ClientRequest;
  const transport: RequestFn =
    target.protocol === 'https:'
      ? (nodeHttpsRequest as unknown as RequestFn)
      : (nodeHttpRequest as unknown as RequestFn);
  const payload = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  const outgoing: Record<string, string> = { ...headers };
  if (payload && outgoing['content-length'] === undefined) {
    outgoing['content-length'] = String(payload.length);
  }

  return new Promise((resolve, reject) => {
    const req = transport(
      target,
      { method, headers: outgoing },
      (res: IncomingMessage) => {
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
      reject(error instanceof ApiError ? error : new ApiError(String(error)));
    });
    if (payload) req.write(payload);
    req.end();
  });
}
