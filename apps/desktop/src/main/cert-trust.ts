/**
 * Trust-on-first-use store for the lab server's self-signed certificate.
 *
 * The certificate is remembered per server origin as its SHA-256 fingerprint.
 * A later connection only succeeds when the server presents the exact same
 * certificate; anything else sends the user back to the confirmation prompt,
 * which keeps a swapped certificate (man-in-the-middle) from going unnoticed.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { normaliseFingerprint, type PeerCertificateInfo } from './api-client';

/** Name of the file inside the client data directory. */
export const TRUST_FILE_NAME = 'trusted-certs.json';

/** One remembered certificate. */
export interface TrustedCertificate {
  /** SHA-256 fingerprint: lowercase hex, no separators. */
  fingerprint256: string;
  subject: string;
  issuer: string;
  validTo: string;
  /** ISO timestamp of when the user accepted it. */
  trustedAt: string;
}

/** Everything remembered, keyed by origin (`scheme://host:port`). */
export interface TrustStore {
  version: 1;
  origins: Record<string, TrustedCertificate>;
}

/** Absolute path of the store inside a client data directory. */
export function trustFilePath(clientDataDir: string): string {
  return path.join(clientDataDir, TRUST_FILE_NAME);
}

/** An empty store, used for first launches and unreadable files. */
export function emptyTrustStore(): TrustStore {
  return { version: 1, origins: {} };
}

/** Reads the store, returning an empty one when missing or malformed. */
export function loadTrustStore(clientDataDir: string): TrustStore {
  try {
    const file = trustFilePath(clientDataDir);
    if (!existsSync(file)) {
      return emptyTrustStore();
    }
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object') {
      return emptyTrustStore();
    }
    const row = parsed as Record<string, unknown>;
    const origins = row['origins'];
    if (!origins || typeof origins !== 'object') {
      return emptyTrustStore();
    }
    return { version: 1, origins: sanitiseOrigins(origins as Record<string, unknown>) };
  } catch {
    return emptyTrustStore();
  }
}

function sanitiseOrigins(raw: Record<string, unknown>): Record<string, TrustedCertificate> {
  const origins: Record<string, TrustedCertificate> = {};
  for (const [origin, value] of Object.entries(raw)) {
    if (!value || typeof value !== 'object') continue;
    const row = value as Record<string, unknown>;
    const fingerprint = normaliseFingerprint(row['fingerprint256'] as string);
    if (fingerprint === '') continue;
    origins[origin] = {
      fingerprint256: fingerprint,
      subject: typeof row['subject'] === 'string' ? row['subject'] : '',
      issuer: typeof row['issuer'] === 'string' ? row['issuer'] : '',
      validTo: typeof row['validTo'] === 'string' ? row['validTo'] : '',
      trustedAt: typeof row['trustedAt'] === 'string' ? row['trustedAt'] : '',
    };
  }
  return origins;
}

/** Writes the store atomically; returns false when the disk rejects it. */
export function saveTrustStore(clientDataDir: string, store: TrustStore): boolean {
  try {
    mkdirSync(clientDataDir, { recursive: true });
    const file = trustFilePath(clientDataDir);
    const temp = `${file}.tmp`;
    writeFileSync(temp, `${JSON.stringify(store, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(temp, file);
    return true;
  } catch {
    return false;
  }
}

/** Fingerprint trusted for `origin`, or `null`. */
export function trustedFingerprint(store: TrustStore, origin: string): string | null {
  const entry = store.origins[origin];
  return entry ? entry.fingerprint256 : null;
}

/** Returns a new store that remembers `info` for `origin`. */
export function rememberCertificate(
  store: TrustStore,
  origin: string,
  info: PeerCertificateInfo,
  now: Date = new Date(),
): TrustStore {
  return {
    version: 1,
    origins: {
      ...store.origins,
      [origin]: {
        fingerprint256: normaliseFingerprint(info.fingerprint256),
        subject: info.subject,
        issuer: info.issuer,
        validTo: info.validTo,
        trustedAt: now.toISOString(),
      },
    },
  };
}

/** One remembered certificate together with the origin it belongs to. */
export interface TrustedCertificateEntry extends TrustedCertificate {
  origin: string;
}

/** Lists remembered certificates, most recently trusted first. */
export function listCertificates(store: TrustStore): TrustedCertificateEntry[] {
  return Object.entries(store.origins)
    .map(([origin, cert]) => ({ origin, ...cert }))
    .sort((a, b) => {
      const left = Date.parse(a.trustedAt);
      const right = Date.parse(b.trustedAt);
      if (Number.isFinite(left) && Number.isFinite(right) && left !== right) {
        return right - left;
      }
      return a.origin.localeCompare(b.origin);
    });
}

/** Drops the remembered certificate for one origin. */
export function forgetCertificate(store: TrustStore, origin: string): TrustStore {
  const origins = { ...store.origins };
  delete origins[origin];
  return { version: 1, origins };
}

/**
 * Overlays certificates accepted during this run onto the persisted store.
 *
 * The data directory can reject writes (read-only profile, restrictive
 * permissions). The client still honours those decisions until it exits, so the
 * settings list must show them too instead of reporting zero entries.
 */
export function mergeSessionTrust(
  store: TrustStore,
  session: ReadonlyMap<string, TrustedCertificate>,
): TrustStore {
  if (session.size === 0) {
    return store;
  }
  return { version: 1, origins: { ...store.origins, ...Object.fromEntries(session) } };
}

/**
 * SHA-256 fingerprint of a PEM certificate, matching node's `fingerprint256`.
 *
 * Electron's `certificate-error` / `setCertificateVerifyProc` hand out PEM data
 * instead of node's peer-certificate object, so both paths share this hash.
 */
export function fingerprintFromPem(pem: string): string {
  const match = /-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/.exec(pem);
  const body = match ? match[1] : pem;
  const der = Buffer.from(body.replace(/\s+/g, ''), 'base64');
  return createHash('sha256').update(der).digest('hex');
}
