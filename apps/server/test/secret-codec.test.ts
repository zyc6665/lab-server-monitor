import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';

import {
  SECRET_KEY_BYTES,
  SecretCodecError,
  decodeSecret,
  encodeSecret,
  isEncodedSecret,
} from '../src/storage/secret-codec';

describe('portable secret codec', () => {
  const key = randomBytes(SECRET_KEY_BYTES);

  it('round-trips UTF-8, binary and empty payloads', () => {
    const payloads = [
      Buffer.from('管理员密码 / unicode ✓', 'utf8'),
      Buffer.from(Array.from({ length: 256 }, (_, i) => i)),
      Buffer.alloc(0),
    ];
    for (const payload of payloads) {
      const blob = encodeSecret(payload, key);
      expect(isEncodedSecret(blob)).toBe(true);
      expect(decodeSecret(blob, key).equals(payload)).toBe(true);
    }
  });

  it('uses a fresh IV each time', () => {
    const plain = Buffer.from('same input');
    expect(encodeSecret(plain, key).equals(encodeSecret(plain, key))).toBe(false);
  });

  it('rejects tampered ciphertext and the wrong key', () => {
    const blob = encodeSecret(Buffer.from('top-secret'), key);
    const tampered = Buffer.from(blob);
    tampered[tampered.length - 1] ^= 0xff;
    expect(() => decodeSecret(tampered, key)).toThrow(SecretCodecError);
    expect(() => decodeSecret(blob, randomBytes(SECRET_KEY_BYTES))).toThrow(SecretCodecError);
  });

  it('rejects non-portable blobs and invalid key lengths', () => {
    expect(isEncodedSecret(Buffer.from('not-a-portable-blob'))).toBe(false);
    expect(() => decodeSecret(Buffer.from('not-a-portable-blob'), key)).toThrow(SecretCodecError);
    expect(() => encodeSecret(Buffer.from('x'), randomBytes(16))).toThrow(SecretCodecError);
  });
});
