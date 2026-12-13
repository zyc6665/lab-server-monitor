/**
 * Session wrapper around one central ServerMonitor instance.
 *
 * Owns the cookie jar, performs the HTML login form post (the JSON API has no
 * login endpoint) and proxies API calls for the renderer. One instance lives in
 * the Electron main process for the lifetime of the app; switching servers
 * clears it so cookies can never leak across origins.
 */
import type { ApiResult, Identity } from '../shared/types';
import { SESSION_COOKIE } from './remember-session';
import { ApiError, CookieJar, type StoredCookie, httpRequest, type HttpRequestOptions, type TlsTrust } from './api-client';
import { EventFeed, originOf, type EventFeedState, type FeedEvent } from './events';
import { saveAttachment, type ExportKind } from './save-attachment';
import { openTerminalStream } from './terminal';

/** Login outcome and the identity resolved afterwards. */
export interface LoginOutcome {
  ok: boolean;
  error?: string;
  identity?: Identity;
}

/** Maps a failed `POST /login` status to the message shown in the renderer. */
export function loginErrorMessage(status: number, body: string): string {
  if (status === 401 || status === 400) {
    return extractErrorText(body) ?? '用户名或密码错误';
  }
  if (status === 429) {
    return '尝试过于频繁，请稍后再试';
  }
  if (status === 0) {
    return '无法连接中心服务端，请检查网络或服务是否已启动';
  }
  return extractErrorText(body) ?? `登录失败（HTTP ${status}）`;
}

/** Pulls the visible error paragraph out of the rendered login page. */
export function extractErrorText(html: string): string | null {
  const match = /<p[^>]*class="[^"]*error[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(html);
  if (!match) return null;
  const text = match[1].replace(/<[^>]+>/g, '').trim();
  return text === '' ? null : text;
}

/** One live connection to a central server. */
export class ServerSession {
  private jar = new CookieJar();
  private baseUrl: string;
  private cached: Identity | null = null;

  constructor(baseUrl: string, private readonly trust?: TlsTrust) {
    this.baseUrl = baseUrl;
  }

  get loginCookie(): StoredCookie | undefined {
    return this.jar.get(SESSION_COOKIE);
  }

  restoreLogin(cookie: StoredCookie): void {
    if (cookie.name === SESSION_COOKIE) this.jar.restore(cookie);
  }

  /** The connected server origin. */
  get serverUrl(): string {
    return this.baseUrl;
  }

  /** Last identity resolved from `/api/auth/me` (renderer boot fallback). */
  get identityCache(): Identity | null {
    return this.cached;
  }

  /**
   * Opens the authenticated event stream for this session.
   *
   * The caller gets a stop function; the feed reconnects by itself. Without a
   * login cookie the server refuses the stream, so this is only started once an
   * identity exists.
   */
  events(handlers: {
    onEvent: (event: FeedEvent) => void;
    onState: (state: EventFeedState) => void;
  }): () => void {
    const feed = new EventFeed({
      baseUrl: this.baseUrl,
      cookieHeader: () => this.jar.header(),
      fingerprint: this.trust?.fingerprintFor(originOf(this.baseUrl)) ?? null,
      onEvent: handlers.onEvent,
      onState: handlers.onState,
    });
    feed.start();
    return () => feed.stop();
  }

  async download(kind: ExportKind, destination: string): Promise<void> {
    await saveAttachment(this.baseUrl, this.jar, this.trust, kind, destination);
  }

  /** Creates a new SSH terminal session on the given host. */
  async terminalCreate(hostName: string, cols: number, rows: number): Promise<{ sessionId?: string; error?: string }> {
    const result = await this.api('/api/ssh/sessions', { method: 'POST', body: { host_name: hostName, cols, rows } });
    const body = (result.json ?? {}) as Record<string, unknown>;
    if (result.status >= 200 && result.status < 300 && typeof body['session_id'] === 'string') {
      return { sessionId: body['session_id'] };
    }
    const message = typeof body['message'] === 'string' ? body['message'] : typeof body['error'] === 'string' ? body['error'] : '无法打开终端';
    return { error: message };
  }

  /** Sends keystrokes to an open terminal session. */
  async terminalInput(sessionId: string, data: string): Promise<boolean> {
    const result = await this.api(`/api/ssh/sessions/${encodeURIComponent(sessionId)}/input`, { method: 'POST', body: { data } });
    return result.status === 204 || (result.status >= 200 && result.status < 300);
  }

  /** Tells the server the terminal was resized. */
  async terminalResize(sessionId: string, cols: number, rows: number): Promise<boolean> {
    const result = await this.api(`/api/ssh/sessions/${encodeURIComponent(sessionId)}/resize`, { method: 'POST', body: { cols, rows } });
    return result.status === 204 || (result.status >= 200 && result.status < 300);
  }

  /** Closes a terminal session. */
  async terminalClose(sessionId: string): Promise<void> {
    await this.api(`/api/ssh/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
  }

  /** Streams terminal output; returns a stop function. */
  terminalStream(sessionId: string, onData: (base64: string) => void, onEnd: () => void): () => void {
    return openTerminalStream({
      baseUrl: this.baseUrl,
      sessionId,
      cookieHeader: () => this.jar.header(),
      fingerprint: this.trust?.fingerprintFor(originOf(this.baseUrl)) ?? null,
      onData,
      onEnd,
    });
  }

  /** Points the session at another server and forgets every cookie. */
  setServerUrl(url: string): void {
    this.baseUrl = url;
    this.jar.clear();
    this.cached = null;
  }

  /** Clears cookies without touching the server URL (logout). */
  clearCookies(): void {
    this.jar.clear();
    this.cached = null;
  }

  /**
   * Logs in through the HTML form endpoint.
   *
   * `POST /login` redirects to `/` on success and renders the login page with
   * status 401 on failure. After a successful redirect the identity is fetched
   * so the renderer can choose a role-specific home screen.
   */
  async login(username: string, password: string): Promise<LoginOutcome> {
    this.jar.clear();
    this.cached = null;
    let response;
    try {
      response = await httpRequest(this.baseUrl, '/login', this.jar, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'text/html',
        },
        body: new URLSearchParams({ username, password }).toString(),
        timeoutMs: 20_000,
        trust: this.trust,
      });
    } catch (error) {
      if (error instanceof ApiError && error.code === 'CERT_REJECTED') {
        return { ok: false, error: '已取消信任服务器证书，无法连接' };
      }
      if (error instanceof ApiError && error.code === 'CERT_FINGERPRINT_CHANGED') {
        return { ok: false, error: '服务器证书已变更且未获信任，已中止连接' };
      }
      return { ok: false, error: loginErrorMessage(0, String(error)) };
    }
    if (response.status !== 200) {
      // Redirect responses end at the login/first page; a 401/429 keeps the
      // rendered form, whose error paragraph is the server's own message.
      return { ok: false, error: loginErrorMessage(response.status, response.text) };
    }
    const identity = await this.identity();
    if (!identity) {
      return { ok: false, error: '登录后无法读取账号信息，请稍后重试' };
    }
    return { ok: true, identity };
  }

  /** Resolves the signed-in identity, or `null` when the cookie is missing. */
  async identity(): Promise<Identity | null> {
    let response;
    try {
      response = await httpRequest(this.baseUrl, '/api/auth/me', this.jar, {
        headers: { accept: 'application/json' },
        trust: this.trust,
      });
    } catch {
      return null;
    }
    if (response.status !== 200) {
      this.cached = null;
      return null;
    }
    const parsed = parseJson(response.text);
    if (!isIdentity(parsed)) {
      return null;
    }
    this.cached = parsed;
    return parsed;
  }

  /** Ends the session server-side; failures are ignored by the caller. */
  async logout(): Promise<void> {
    try {
      await httpRequest(this.baseUrl, '/logout', this.jar, {
        method: 'POST',
        headers: { accept: 'text/html' },
        trust: this.trust,
      });
    } catch {
      /* the local jar is cleared regardless */
    }
    this.clearCookies();
  }

  /**
   * Proxies one API call.
   *
   * Writes carry the session CSRF token from the cached identity; unsafe paths
   * without a known token fail loudly instead of silently dropping the write.
   */
  async api(path: string, init: { method?: string; body?: unknown } = {}): Promise<ApiResult> {
    const method = (init.method ?? 'GET').toUpperCase();
    const headers: Record<string, string> = { accept: 'application/json' };
    let body: string | undefined;
    if (init.body !== undefined) {
      body = JSON.stringify(init.body);
      headers['content-type'] = 'application/json';
    }
    if (method !== 'GET' && method !== 'HEAD') {
      const identity = this.cached ?? (await this.identity());
      if (identity?.csrf_token) {
        headers['x-csrf-token'] = identity.csrf_token;
      }
    }
    let response;
    try {
      response = await httpRequest(this.baseUrl, path, this.jar, {
        method,
        headers,
        body,
        timeoutMs: 20_000,
        trust: this.trust,
      });
    } catch (error) {
      if (error instanceof ApiError) {
        return { status: 0, json: { error: 'network_error', message: error.message } };
      }
      throw error;
    }
    return { status: response.status, json: parseJson(response.text) };
  }
}

/** Parses a JSON body, returning `null` when the payload is not JSON. */
export function parseJson(text: string): unknown {
  if (text === '') return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function isIdentity(value: unknown): value is Identity {
  if (!value || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return row['logged_in'] === true
    && typeof row['username'] === 'string'
    && (row['role'] === 'admin' || row['role'] === 'operator' || row['role'] === 'viewer')
    && (row['scope'] === 'all' || row['scope'] === 'self');
}

/** Re-export for callers that only need the transport option type. */
export type { HttpRequestOptions };
