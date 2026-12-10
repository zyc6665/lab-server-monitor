import { afterEach, describe, expect, it } from 'vitest';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

import { SECRET_KEY_BYTES } from '../src/storage/secret-codec';
import {
  SECRET_KEY_FILE_NAME,
  SecretKeyError,
  resolveSecretKey,
} from '../src/storage/secret-key';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'sm-secret-key-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs.length = 0;
});

describe('resolveSecretKey', () => {
  it('creates a 32-byte key file once and reloads it', () => {
    const dataDir = tempDir();
    const first = resolveSecretKey({ dataDir, env: {} });
    expect(first.source).toBe('created');
    expect(first.key).not.toBeNull();
    expect(first.key?.length).toBe(SECRET_KEY_BYTES);
    expect(first.path).toBe(path.join(dataDir, SECRET_KEY_FILE_NAME));
    expect(readFileSync(first.path, 'utf8').startsWith('SMKEY1:')).toBe(true);
    expect(statSync(first.path).size).toBeGreaterThan(0);

    const second = resolveSecretKey({ dataDir, env: {} });
    expect(second.source).toBe('file');
    expect(second.key?.equals(first.key as Buffer)).toBe(true);
  });

  it('returns null when create is false and no key exists', () => {
    const dataDir = tempDir();
    const resolved = resolveSecretKey({ dataDir, env: {}, create: false });
    expect(resolved.source).toBe('none');
    expect(resolved.key).toBeNull();
  });

  it('accepts base64 and hex environment overrides', () => {
    const raw = randomBytes(SECRET_KEY_BYTES);
    const fromBase64 = resolveSecretKey({
      dataDir: tempDir(),
      env: { SERVERMONITOR_SECRET_KEY: raw.toString('base64') },
    });
    expect(fromBase64.source).toBe('env');
    expect(fromBase64.key?.equals(raw)).toBe(true);

    const fromHex = resolveSecretKey({
      dataDir: tempDir(),
      env: { SERVERMONITOR_SECRET_KEY: raw.toString('hex') },
    });
    expect(fromHex.key?.equals(raw)).toBe(true);
  });

  it('rejects malformed key material', () => {
    expect(() =>
      resolveSecretKey({ dataDir: tempDir(), env: { SERVERMONITOR_SECRET_KEY: 'too-short' } }),
    ).toThrow(SecretKeyError);
  });

  it('honours SERVERMONITOR_SECRET_KEY_FILE and never creates it implicitly', () => {
    const dir = tempDir();
    const keyPath = path.join(dir, 'custom.key');
    const raw = randomBytes(SECRET_KEY_BYTES);
    writeFileSync(keyPath, `SMKEY1:${raw.toString('base64')}\n`, { mode: 0o600 });
    const resolved = resolveSecretKey({
      dataDir: tempDir(),
      env: { SERVERMONITOR_SECRET_KEY_FILE: keyPath },
      create: true,
    });
    expect(resolved.path).toBe(path.resolve(keyPath));
    expect(resolved.source).toBe('file');
    expect(resolved.key?.equals(raw)).toBe(true);

    const missing = path.join(dir, 'missing.key');
    expect(() =>
      resolveSecretKey({
        dataDir: tempDir(),
        env: { SERVERMONITOR_SECRET_KEY_FILE: missing },
        create: true,
      }),
    ).toThrow(/configured secret key file does not exist/);
  });

  it.skipIf(process.platform === 'win32')('rejects a group/world-readable key file', () => {
    const dir = tempDir();
    const keyPath = path.join(dir, 'loose.key');
    writeFileSync(keyPath, `SMKEY1:${randomBytes(SECRET_KEY_BYTES).toString('base64')}\n`, {
      mode: 0o644,
    });
    chmodSync(keyPath, 0o644);
    expect(() => resolveSecretKey({ dataDir: dir, env: {}, create: false })).not.toThrow();
    expect(() =>
      resolveSecretKey({
        dataDir: dir,
        env: { SERVERMONITOR_SECRET_KEY_FILE: keyPath },
        create: false,
      }),
    ).toThrow(/accessible by group\/others/);
  });
});
