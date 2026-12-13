/** One live SSH terminal stream from the central server to the renderer. */
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { normaliseFingerprint } from './api-client';

export interface TerminalStreamOptions {
  baseUrl: string;
  sessionId: string;
  cookieHeader: () => string;
  fingerprint: string | null;
  onData: (base64: string) => void;
  onEnd: () => void;
}

/** Splits `data:` lines out of the growing SSE buffer. */
export function terminalFrames(buffer: string): { chunks: string[]; rest: string } {
  const chunks: string[] = [];
  let rest = buffer;
  for (;;) {
    const boundary = rest.indexOf('\n\n');
    if (boundary < 0) break;
    const raw = rest.slice(0, boundary);
    rest = rest.slice(boundary + 2);
    for (const line of raw.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const value = line.slice(5).trim();
      if (value !== '') chunks.push(value);
    }
  }
  return { chunks, rest };
}

/** Opens `GET /api/ssh/sessions/{id}/stream`; returns a stop function. */
export function openTerminalStream(options: TerminalStreamOptions): () => void {
  const url = new URL(`/api/ssh/sessions/${encodeURIComponent(options.sessionId)}/stream`, options.baseUrl);
  const secure = url.protocol === 'https:';
  const expected = options.fingerprint ? normaliseFingerprint(options.fingerprint) : null;
  const headers: Record<string, string> = { accept: 'text/event-stream', 'cache-control': 'no-cache' };
  const cookie = options.cookieHeader();
  if (cookie !== '') headers.cookie = cookie;

  let stopped = false;
  let request: ReturnType<typeof httpRequest> | null = null;

  const finish = (): void => {
    if (stopped) return;
    stopped = true;
    try {
      request?.destroy();
    } catch {
      // already gone
    }
    options.onEnd();
  };

  const onResponse = (response: IncomingMessage): void => {
    if (response.statusCode !== 200) {
      response.resume();
      finish();
      return;
    }
    if (expected) {
      const socket = response.socket as import('node:tls').TLSSocket;
      const info = socket.getPeerCertificate?.();
      const actual = info?.fingerprint256 ? normaliseFingerprint(info.fingerprint256) : null;
      if (!actual || actual !== expected) {
        response.destroy();
        finish();
        return;
      }
    }
    let buffer = '';
    response.setEncoding('utf8');
    response.on('data', (chunk: string) => {
      buffer += chunk;
      const parsed = terminalFrames(buffer);
      buffer = parsed.rest;
      for (const value of parsed.chunks) options.onData(value);
    });
    response.on('end', finish);
    response.on('close', finish);
    response.on('error', finish);
  };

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
        ...(secure && expected ? { rejectUnauthorized: false } : {}),
      },
      onResponse,
    );
    request.on('error', finish);
    request.end();
  } catch {
    finish();
  }

  return (): void => {
    if (stopped) return;
    stopped = true;
    try {
      request?.destroy();
    } catch {
      // already gone
    }
  };
}
