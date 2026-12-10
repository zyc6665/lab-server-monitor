import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { normalizeServerUrl } from './lifecycle';

/** File kept under Electron's per-user `userData` directory. */
export const CLIENT_CONFIG_FILE_NAME = 'client-config.json';

export interface ClientConfig {
  /** Normalised central-server origin. */
  serverUrl: string;
}

export class ClientConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClientConfigError';
  }
}

export function clientConfigPath(userDataDir: string): string {
  return path.join(userDataDir, CLIENT_CONFIG_FILE_NAME);
}

/**
 * Read the saved central-server address.
 *
 * A missing file is normal on first run and returns `null`. Malformed JSON or
 * an invalid URL throws so the caller can surface a clear error instead of
 * silently connecting somewhere unexpected.
 */
export function readClientConfig(userDataDir: string): ClientConfig | null {
  let raw: string;
  try {
    raw = readFileSync(clientConfigPath(userDataDir), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw new ClientConfigError(`无法读取客户端配置：${String(error)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ClientConfigError('客户端配置不是有效的 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || typeof (parsed as { serverUrl?: unknown }).serverUrl !== 'string') {
    throw new ClientConfigError('客户端配置缺少 serverUrl');
  }
  const serverUrl = normalizeServerUrl((parsed as { serverUrl: string }).serverUrl);
  if (!serverUrl) {
    throw new ClientConfigError('客户端配置中的 serverUrl 无效');
  }
  return { serverUrl };
}

/** Persist a normalised server address, creating `userData` when necessary. */
export function writeClientConfig(userDataDir: string, serverUrl: string): ClientConfig {
  const normalized = normalizeServerUrl(serverUrl);
  if (!normalized) {
    throw new ClientConfigError('中心服务端地址无效');
  }
  mkdirSync(userDataDir, { recursive: true });
  const payload: ClientConfig = { serverUrl: normalized };
  writeFileSync(
    clientConfigPath(userDataDir),
    `${JSON.stringify(payload, null, 2)}\n`,
    { encoding: 'utf8', mode: 0o600 },
  );
  return payload;
}

/** Remove the saved address (used by tests and an explicit reset). */
export function clearClientConfig(userDataDir: string): void {
  rmSync(clientConfigPath(userDataDir), { force: true });
}
