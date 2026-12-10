import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { SECRET_KEY_BYTES } from './secret-codec';

/** Default file name under the data directory for the portable AES key. */
export const SECRET_KEY_FILE_NAME = 'secrets.key';

const FILE_PREFIX = 'SMKEY1:';

/** Thrown when configured secret-key material is missing or malformed. */
export class SecretKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretKeyError';
  }
}

export interface ResolveSecretKeyOptions {
  /** Data directory that owns the default `secrets.key` file. */
  dataDir: string;
  /** Environment to read (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /**
   * Create a new key file when none exists. Windows desktop boots pass `false`
   * so DPAPI remains the only backend unless an AES key was explicitly supplied
   * or a migrated `secrets.key` already exists. Headless servers pass `true`.
   */
  create?: boolean;
}

export interface ResolvedSecretKey {
  /** Null only when `create: false` and no key file/override exists. */
  key: Buffer | null;
  /** File path, or `<SERVERMONITOR_SECRET_KEY>` for an environment override. */
  path: string;
  source: 'env' | 'file' | 'created' | 'none';
}

function decodeKeyMaterial(raw: string, label: string): Buffer {
  const trimmed = raw.trim();
  if (trimmed === '') {
    throw new SecretKeyError(`${label} is empty`);
  }
  const withoutPrefix = trimmed.startsWith(FILE_PREFIX) ? trimmed.slice(FILE_PREFIX.length) : trimmed;
  let key: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(withoutPrefix)) {
    key = Buffer.from(withoutPrefix, 'hex');
  } else {
    key = Buffer.from(withoutPrefix, 'base64');
  }
  if (key.length !== SECRET_KEY_BYTES) {
    throw new SecretKeyError(`${label} must decode to ${SECRET_KEY_BYTES} bytes`);
  }
  return key;
}

function assertPrivateKeyFile(filePath: string): void {
  if (process.platform === 'win32') {
    // Windows does not expose POSIX modes; the per-user profile ACL is the
    // effective boundary. The file is still created with a restrictive ACL by
    // the OS, so there is nothing meaningful to check here.
    return;
  }
  let mode: number;
  try {
    mode = fs.statSync(filePath).mode & 0o777;
  } catch (err) {
    throw new SecretKeyError(`cannot stat secret key file ${filePath}: ${(err as Error).message}`);
  }
  if ((mode & 0o077) !== 0) {
    throw new SecretKeyError(
      `secret key file ${filePath} is accessible by group/others (mode ${mode.toString(8)}); run: chmod 600 ${filePath}`,
    );
  }
}

function readKeyFile(filePath: string): Buffer {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new SecretKeyError(`cannot read secret key file ${filePath}: ${(err as Error).message}`);
  }
  assertPrivateKeyFile(filePath);
  return decodeKeyMaterial(raw, `secret key file ${filePath}`);
}

function createKeyFile(filePath: string): Buffer {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const key = randomBytes(SECRET_KEY_BYTES);
  try {
    fs.writeFileSync(filePath, `${FILE_PREFIX}${key.toString('base64')}\n`, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
  } catch (err) {
    // Another process may have won the create race; reuse its key instead.
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      return readKeyFile(filePath);
    }
    throw new SecretKeyError(`cannot create secret key file ${filePath}: ${(err as Error).message}`);
  }
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    /* Windows does not implement POSIX modes; the user-profile ACL still applies. */
  }
  return key;
}

/**
 * Resolve the portable AES key for encrypted settings/session values.
 *
 * Precedence: `SERVERMONITOR_SECRET_KEY` (base64 or 64-char hex) >
 * `SERVERMONITOR_SECRET_KEY_FILE` > `<dataDir>/secrets.key`. The default file is
 * created with mode 0600 when `create` is true.
 */
export function resolveSecretKey(options: ResolveSecretKeyOptions): ResolvedSecretKey {
  const env = options.env ?? process.env;
  const override = env['SERVERMONITOR_SECRET_KEY']?.trim();
  if (override) {
    return {
      key: decodeKeyMaterial(override, 'SERVERMONITOR_SECRET_KEY'),
      path: '<SERVERMONITOR_SECRET_KEY>',
      source: 'env',
    };
  }

  const configuredPath = env['SERVERMONITOR_SECRET_KEY_FILE']?.trim();
  const keyPath = path.resolve(configuredPath || path.join(options.dataDir, SECRET_KEY_FILE_NAME));
  if (fs.existsSync(keyPath)) {
    return { key: readKeyFile(keyPath), path: keyPath, source: 'file' };
  }
  if (configuredPath) {
    // An explicitly configured path is a read-only input. Creating a fresh key
    // there would silently make an existing database undecryptable when the
    // operator mistyped the path.
    throw new SecretKeyError(`configured secret key file does not exist: ${keyPath}`);
  }
  if (options.create === false) {
    return { key: null, path: keyPath, source: 'none' };
  }
  return { key: createKeyFile(keyPath), path: keyPath, source: 'created' };
}
