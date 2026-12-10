import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/** AES-256-GCM key length used by the portable secret backend. */
export const SECRET_KEY_BYTES = 32;

/** Magic prefix that distinguishes portable AES blobs from Windows DPAPI blobs. */
const MAGIC = Buffer.from('SMENC1', 'ascii');
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** Thrown when a portable secret blob cannot be decoded. */
export class SecretCodecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretCodecError';
  }
}

function assertKey(key: Buffer): void {
  if (key.length !== SECRET_KEY_BYTES) {
    throw new SecretCodecError(`secret key must be ${SECRET_KEY_BYTES} bytes`);
  }
}

/** True when `blob` was produced by {@link encodeSecret}. */
export function isEncodedSecret(blob: Buffer): boolean {
  return blob.length >= MAGIC.length + IV_BYTES + TAG_BYTES && blob.subarray(0, MAGIC.length).equals(MAGIC);
}

/**
 * Encrypt `plain` with AES-256-GCM and return a self-describing blob.
 *
 * Layout: `SMENC1` magic (6 bytes) + random IV (12) + auth tag (16) + ciphertext.
 * A fresh random IV is generated on every call, so encrypting the same value
 * twice produces different blobs.
 */
export function encodeSecret(plain: Buffer, key: Buffer): Buffer {
  assertKey(key);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), ciphertext]);
}

/** Decrypt a blob produced by {@link encodeSecret}. */
export function decodeSecret(blob: Buffer, key: Buffer): Buffer {
  assertKey(key);
  if (!isEncodedSecret(blob)) {
    throw new SecretCodecError('not a portable secret blob');
  }
  const ivStart = MAGIC.length;
  const tagStart = ivStart + IV_BYTES;
  const bodyStart = tagStart + TAG_BYTES;
  const iv = blob.subarray(ivStart, tagStart);
  const tag = blob.subarray(tagStart, bodyStart);
  const ciphertext = blob.subarray(bodyStart);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new SecretCodecError('secret payload authentication failed');
  }
}
