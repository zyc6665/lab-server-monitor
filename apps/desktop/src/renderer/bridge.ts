/**
 * Typed access to the preload bridge plus the small data helpers the views use.
 *
 * Every server call goes through `window.desktopBridge.api.request`, which the
 * main process proxies with the session cookie. The renderer has no network
 * access of its own (CSP `connect-src 'none'`).
 */
import { noteSync } from './sync';
import type { MemberNotice } from '../shared/member-notices';
import type { ApiResult, Identity, LoginResult, TrustedCertificateView } from '../shared/types';

/** The bridge exposed by `src/main/preload.ts`. */
export interface DesktopBridge {
  isDesktop: true;
  windowAction(action: 'minimize' | 'maximize' | 'close'): Promise<{ ok: boolean }>;
  memberNotice?(kind: MemberNotice): Promise<void>;
  api: {
    identity(): Promise<Identity | null>;
    login(username: string, password: string, remember: boolean, serverUrl: string): Promise<LoginResult>;
    register(payload: {
      code: string; username: string; password: string;
      displayName: string; email?: string; studentId?: string;
    }): Promise<{ ok: boolean; error?: string }>;
    probe(): Promise<boolean>;
    logout(): Promise<void>;
    request(path: string, init?: { method?: string; body?: unknown }): Promise<ApiResult>;
    download(kind: 'backup' | 'config' | 'mine' | 'logs'): Promise<boolean>;
    serverInfo(): Promise<{ url: string; canRemember?: boolean; resume?: boolean; notice?: string }>;
    trustedCertificates(): Promise<TrustedCertificateView[]>;
    forgetCertificate(origin: string): Promise<boolean>;
    switchServer(): Promise<boolean>;
  };
  terminal?: {
    create(host: string, cols: number, rows: number): Promise<{ sessionId?: string; error?: string }>;
    input(sessionId: string, data: string): Promise<boolean>;
    resize(sessionId: string, cols: number, rows: number): Promise<boolean>;
    close(sessionId: string): Promise<boolean>;
    onData(callback: (payload: unknown) => void): () => void;
    onEnd(callback: (payload: unknown) => void): () => void;
  };
  events?: {
    onEvent(callback: (payload: unknown) => void): () => void;
    onState(callback: (payload: unknown) => void): () => void;
    state?(): Promise<unknown>;
  };
  checkForUpdate?(force?: boolean): Promise<unknown>;
  downloadUpdate?(payload?: unknown): Promise<unknown>;
  installUpdate?(payload?: unknown): Promise<unknown>;
  getUpdateStatus?(): Promise<unknown>;
  onUpdateStatus?(callback: (payload: unknown) => void): () => void;
}

declare global {
  interface Window {
    desktopBridge?: DesktopBridge;
  }
}

/** The bridge; throws when the renderer runs outside Electron during tests. */
export function bridge(): DesktopBridge {
  const value = window.desktopBridge;
  if (!value) {
    throw new Error('desktop bridge unavailable');
  }
  return value;
}

/** True when the page runs inside the Electron shell. */
export function hasBridge(): boolean {
  return Boolean(window.desktopBridge);
}

/** Poll interval shared by every home screen. */
export const REFRESH_MS = 30_000;

/**
 * Sends a mutating request through the bridge; throws with the server's
 * message unless the response is 2xx. Write requests carry the CSRF token
 * automatically in the main process.
 */
export async function postJson<T = unknown>(path: string, body: unknown = {}): Promise<T> {
  return sendJson<T>('POST', path, body);
}

export class ApiRequestError extends Error {
  constructor(message: string, readonly payload: unknown) { super(message); }
}

/** Sends a PATCH/PUT/DELETE request through the bridge with the same error handling. */
export async function sendJson<T = unknown>(
  method: 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  path: string,
  body: unknown = {},
): Promise<T> {
  let result: ApiResult;
  try {
    result = await bridge().api.request(path, { method, body });
  } catch (cause) {
    noteSync(false);
    throw cause;
  }
  if (result.status < 200 || result.status >= 300) {
    // A rejected form or missing record does not tell us the last snapshot is stale.
    if (result.status === 0 || result.status >= 500) noteSync(false);
    const message = errorMessage(result.json) ?? `请求失败（HTTP ${result.status}）`;
    throw new ApiRequestError(message, result.json);
  }
  noteSync(true);
  return result.json as T;
}

/** Fetches JSON from the server; throws with the server's message on failure. */
export async function fetchJson<T>(path: string): Promise<T> {
  let result: ApiResult;
  try {
    result = await bridge().api.request(path);
  } catch (cause) {
    noteSync(false);
    throw cause;
  }
  if (result.status !== 200) {
    // A rejected form or missing record does not tell us the last snapshot is stale.
    if (result.status === 0 || result.status >= 500) noteSync(false);
    const message = errorMessage(result.json) ?? `请求失败（HTTP ${result.status}）`;
    throw new Error(message);
  }
  noteSync(true);
  return result.json as T;
}

/** Extracts a human-readable message from an API error payload. */
export function errorMessage(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const row = payload as Record<string, unknown>;
  for (const key of ['message', 'error']) {
    const value = row[key];
    if (typeof value === 'string' && value !== '') return value;
  }
  return null;
}

/** Formats a number with a unit suffix, or an em dash when missing. */
export function formatNumber(value: unknown, digits = 0): string {
  if (value == null || value === '') return '—';
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return '—';
  return parsed.toLocaleString('zh-CN', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

/** Formats a percentage; returns an em dash when the value is missing. */
export function formatPercent(value: unknown): string {
  if (value == null || value === '') return '—';
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) return '—';
  return `${parsed.toFixed(parsed >= 100 ? 0 : 1)}%`;
}

/** Formats bytes as GiB/TiB for the member storage cards. */
export function formatBytes(value: unknown): string {
  if (value == null || value === '') return '—';
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let size = parsed;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size.toFixed(size >= 100 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

/** Formats an ISO timestamp for display; invalid values pass through. */
export function formatTime(value: unknown): string {
  if (typeof value !== 'string' || value === '') return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('zh-CN', { hour12: false });
}
