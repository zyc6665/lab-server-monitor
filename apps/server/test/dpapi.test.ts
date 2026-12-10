import { afterEach, describe, it, expect } from 'vitest';
import { randomBytes } from 'node:crypto';

import {
  configureSecretFallback,
  dpapiAvailable,
  protect,
  unprotect,
  DpapiUnavailableError,
} from '../src/storage/dpapi';
import { SECRET_KEY_BYTES, encodeSecret, isEncodedSecret } from '../src/storage/secret-codec';

// DPAPI only exists on Windows. `@primno/dpapi` ships prebuilt N-API binaries,
// so on this Windows machine the round-trip MUST pass; the suite is skipped
// (and documented) only on genuinely unsupported platforms so the cross-platform
// CI matrix stays green.
const supported = dpapiAvailable();

afterEach(() => {
  configureSecretFallback(null);
});

describe('dpapi', () => {
  it('reports platform availability as a boolean', () => {
    expect(typeof dpapiAvailable()).toBe('boolean');
  });

  it.skipIf(!supported)('round-trips plaintext through protect/unprotect', () => {
    const plain = Buffer.from('top-secret', 'utf8');
    const blob = protect(plain);

    expect(Buffer.isBuffer(blob)).toBe(true);
    expect(blob.length).toBeGreaterThan(0);
    // Ciphertext must not equal the plaintext.
    expect(Buffer.compare(blob, plain)).not.toBe(0);
    expect(Buffer.compare(unprotect(blob), plain)).toBe(0);
  });

  it.skipIf(!supported)('round-trips non-ASCII and binary payloads', () => {
    const payloads = [
      Buffer.from('管理员密码 / unicode ✓', 'utf8'),
      Buffer.from(Array.from({ length: 256 }, (_, i) => i)),
      Buffer.alloc(0),
    ];

    for (const payload of payloads) {
      const blob = protect(payload);
      expect(Buffer.compare(unprotect(blob), payload)).toBe(0);
    }
  });

  it.skipIf(!supported)('produces a fresh ciphertext each time (random IV)', () => {
    const plain = Buffer.from('same input');
    const first = protect(plain);
    const second = protect(plain);

    expect(Buffer.compare(first, second)).not.toBe(0);
    expect(Buffer.compare(unprotect(first), unprotect(second))).toBe(0);
  });

  it.skipIf(!supported)('throws when asked to unprotect garbage', () => {
    expect(() => unprotect(Buffer.from('not-a-dpapi-blob'))).toThrow();
  });
});

describe('portable secret fallback', () => {
  it('decrypts SMENC1 blobs with the configured key on any platform', () => {
    const key = randomBytes(SECRET_KEY_BYTES);
    configureSecretFallback(key);
    expect(dpapiAvailable()).toBe(true);
    const plain = Buffer.from('portable-secret');
    expect(unprotect(encodeSecret(plain, key)).equals(plain)).toBe(true);
  });

  it('prefers portable encoding when a key is configured, even on Windows', () => {
    const key = randomBytes(SECRET_KEY_BYTES);
    configureSecretFallback(key);
    const plain = Buffer.from('migratable-secret');
    const blob = protect(plain);
    expect(isEncodedSecret(blob)).toBe(true);
    expect(unprotect(blob).equals(plain)).toBe(true);
  });

  it('rejects an SMENC1 blob when no fallback key is configured', () => {
    const blob = encodeSecret(Buffer.from('x'), randomBytes(SECRET_KEY_BYTES));
    expect(() => unprotect(blob)).toThrow(DpapiUnavailableError);
  });
});

// When DPAPI is unavailable, verify that the wrapper fails loudly instead of
// silently returning wrong data.
describe.skipIf(supported)('dpapi unavailable', () => {
  it('throws DpapiUnavailableError', () => {
    expect(() => protect(Buffer.from('x'))).toThrow(DpapiUnavailableError);
  });
});
