/**
 * Startup validation for the portable (`SMENC1`) secret backend.
 *
 * AES-GCM cannot tell a wrong key from a wrong payload until it authenticates,
 * and creating a fresh key over an existing database would make every stored
 * secret undecryptable. Bootstrap therefore scans `app_secrets` *before*
 * deciding whether a missing key file may be created.
 */
import type { Database as SqliteDatabase } from 'better-sqlite3';

import { decodeSecret, isEncodedSecret, SecretCodecError } from './secret-codec';
import { SecretKeyError } from './secret-key';
import { listSecretEntries } from './secrets';

/** Result of scanning the database for portable secret payloads. */
export interface PortableSecretScan {
  /** Total number of stored secrets. */
  total: number;
  /** Secrets encoded with the portable AES envelope. */
  portable: number;
  /** Names of the portable secrets, in storage order. */
  portableNames: string[];
}

/**
 * Ensure every portable secret can be opened with `key`.
 *
 * - No portable secrets: safe to create a new key (fresh database, or a
 *   Windows-only DPAPI database being migrated).
 * - Portable secrets but no key: fail before creating anything; the operator
 *   must restore `secrets.key` or provide `SERVERMONITOR_SECRET_KEY(_FILE)`.
 * - Key present but authentication fails: fail with the affected names so the
 *   operator can distinguish a wrong key from a corrupted database.
 *
 * @throws {SecretKeyError} when the key is missing, mismatched or corrupt.
 */
export function assertPortableSecretsDecryptable(
  db: SqliteDatabase,
  key: Buffer | null,
): PortableSecretScan {
  const entries = listSecretEntries(db);
  const portable = entries.filter((entry) => isEncodedSecret(entry.ciphertext));
  const portableNames = portable.map((entry) => entry.name);

  if (portable.length === 0) {
    return { total: entries.length, portable: 0, portableNames: [] };
  }
  if (key === null) {
    throw new SecretKeyError(
      `database contains ${portable.length} portable secret(s) but no key is configured; ` +
        'restore secrets.key in the data directory or set SERVERMONITOR_SECRET_KEY(_FILE)',
    );
  }

  const failed: string[] = [];
  for (const entry of portable) {
    try {
      decodeSecret(entry.ciphertext, key);
    } catch (err) {
      if (err instanceof SecretCodecError) {
        failed.push(entry.name);
        continue;
      }
      throw err;
    }
  }
  if (failed.length > 0) {
    throw new SecretKeyError(
      `portable secret key cannot decrypt ${failed.length} stored secret(s): ${failed.join(', ')}; ` +
        'restore the matching secrets.key or SERVERMONITOR_SECRET_KEY(_FILE)',
    );
  }
  return { total: entries.length, portable: portable.length, portableNames };
}