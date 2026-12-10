/**
 * Windows DPAPI wrapper for {@link protect} / {@link unprotect}, mirroring
 * `servermanage/security.py::protect_secret` / `unprotect_secret`.
 *
 * The Python oracle calls `CryptProtectData` / `CryptUnprotectData` with:
 * - **current-user scope** (no `CRYPTPROTECT_LOCAL_MACHINE`),
 * - **no optional entropy**,
 * - `CRYPTPROTECT_UI_FORBIDDEN`.
 *
 * `@primno/dpapi` is a pre-built N-API binding (ships x64/arm64 `.node`
 * binaries, no MSVC toolchain needed) that calls the same APIs with the same
 * scope, so blobs are interchangeable with the Python process in both
 * directions.
 */
import { Dpapi, isPlatformSupported } from '@primno/dpapi';

import {
  SECRET_KEY_BYTES,
  decodeSecret,
  encodeSecret,
  isEncodedSecret,
} from './secret-codec';

/** Thrown when no secret backend is available (e.g. non-Windows without a key). */
export class DpapiUnavailableError extends Error {
  constructor(message = 'Windows DPAPI is not available on this platform') {
    super(message);
    this.name = 'DpapiUnavailableError';
  }
}

let fallbackKey: Buffer | null = null;

/**
 * Windows DPAPI blobs start with a version DWORD followed by the provider GUID
 * (`CryptProtectData` output). Detecting the header keeps a Windows data
 * directory from being silently interpreted as raw Linux secrets after a
 * cross-platform copy.
 */
const DPAPI_BLOB_PREFIX = Buffer.from([
  0x01, 0x00, 0x00, 0x00,
  0xd0, 0x8c, 0x9d, 0xdf, 0x01, 0x15, 0xd1, 0x11,
  0x8a, 0x39, 0x00, 0xc0, 0x4f, 0xc2, 0x97, 0xeb,
]);

/** True when `blob` looks like a Windows DPAPI-protected payload. */
export function isDpapiBlob(blob: Buffer): boolean {
  return blob.length >= DPAPI_BLOB_PREFIX.length
    && blob.subarray(0, DPAPI_BLOB_PREFIX.length).equals(DPAPI_BLOB_PREFIX);
}

/** True only where the Windows DPAPI binding can actually run. */
export function isDpapiPlatformSupported(): boolean {
  return isPlatformSupported;
}

/**
 * Install the portable AES-256-GCM key used when DPAPI is unavailable (Linux
 * headless server) or when reading a blob that was written by that backend.
 * Pass `null` to disable the fallback (used by tests).
 */
export function configureSecretFallback(key: Buffer | null): void {
  if (key !== null && key.length !== SECRET_KEY_BYTES) {
    throw new DpapiUnavailableError(`secret fallback key must be ${SECRET_KEY_BYTES} bytes`);
  }
  fallbackKey = key;
}

/** True when either Windows DPAPI or a portable fallback key can protect data. */
export function dpapiAvailable(): boolean {
  return isPlatformSupported || fallbackKey !== null;
}

function requireDpapi(): void {
  if (!isPlatformSupported) {
    throw new DpapiUnavailableError();
  }
}

/**
 * A zero-length view over a real 1-byte backing store.
 *
 * `CryptProtectData` rejects a NULL `pbData` even when `cbData == 0`
 * (`ERROR_INVALID_PARAMETER`, code 87). The Python oracle works around this in
 * `_make_in_blob` by passing a valid 1-byte buffer with `cbData = 0`; giving
 * the addon a zero-length typed-array *view* over allocated memory reproduces
 * that: the length is 0 but the data pointer is non-NULL, so empty secrets
 * protect/unprotect exactly like Python's.
 */
const EMPTY_BACKING = new ArrayBuffer(1);

function asDpapiInput(data: Buffer): Uint8Array {
  if (data.length === 0) {
    return new Uint8Array(EMPTY_BACKING, 0, 0);
  }
  return data;
}

/**
 * Encrypts `plain` with the current Windows user's DPAPI key and returns the
 * opaque ciphertext blob. Matches `security.protect_secret`.
 */
export function protect(plain: Buffer): Buffer {
  // Prefer the portable backend whenever a key is configured, even on Windows:
  // this keeps newly written secrets migratable to a Linux server. Existing
  // DPAPI blobs are still readable through unprotect().
  if (fallbackKey !== null) {
    return encodeSecret(plain, fallbackKey);
  }
  if (isPlatformSupported) {
    const encrypted = Dpapi.protectData(asDpapiInput(plain), null, 'CurrentUser');
    return Buffer.from(encrypted);
  }
  throw new DpapiUnavailableError();
}

/**
 * Decrypts a blob produced by {@link protect} (or by Python's
 * `protect_secret`) for the current Windows user. Portable `SMENC1` blobs are
 * decoded with the configured fallback key regardless of platform, so a data
 * directory can move between Windows and Linux.
 */
export function unprotect(blob: Buffer): Buffer {
  if (isEncodedSecret(blob)) {
    if (fallbackKey === null) {
      throw new DpapiUnavailableError('portable secret key is not configured');
    }
    return decodeSecret(blob, fallbackKey);
  }
  if (!isPlatformSupported && fallbackKey !== null) {
    if (isDpapiBlob(blob)) {
      throw new DpapiUnavailableError(
        'DPAPI-protected secret cannot be read on this platform; migrate it on Windows first',
      );
    }
    // Linux databases written before the portable backend stored raw session
    // secrets. Preserve those values instead of trying (and failing) to hand
    // them to DPAPI.
    return Buffer.from(blob);
  }
  requireDpapi();
  const decrypted = Dpapi.unprotectData(asDpapiInput(blob), null, 'CurrentUser');
  return Buffer.from(decrypted);
}
