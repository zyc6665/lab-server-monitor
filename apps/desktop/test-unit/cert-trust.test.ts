/**
 * Trust-on-first-use store: fingerprint formatting, PEM hashing and the
 * persistence round-trip used to remember a self-signed certificate.
 */
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { formatFingerprint, normaliseFingerprint, type PeerCertificateInfo } from '../src/main/api-client';
import {
  emptyTrustStore,
  fingerprintFromPem,
  forgetCertificate,
  listCertificates,
  loadTrustStore,
  mergeSessionTrust,
  rememberCertificate,
  saveTrustStore,
  trustFilePath,
  trustedFingerprint,
} from '../src/main/cert-trust';
import type { TrustedCertificate } from '../src/main/cert-trust';

const CERT_PATH = path.join(__dirname, 'fixtures', 'self-signed.crt');

let dir = '';

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'sm-trust-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function info(overrides: Partial<PeerCertificateInfo> = {}): PeerCertificateInfo {
  return {
    fingerprint256: 'aa'.repeat(32),
    subject: 'CN=127.0.0.1, O=ServerMonitor Test',
    issuer: 'CN=127.0.0.1',
    validFrom: '2026-01-01T00:00:00.000Z',
    validTo: '2036-01-01T00:00:00.000Z',
    subjectAltName: 'IP Address:127.0.0.1',
    ...overrides,
  };
}

describe('fingerprint helpers', () => {
  it('normalises colon-separated fingerprints to lowercase hex', () => {
    expect(normaliseFingerprint('E0:D9:05:7C')).toBe('e0d9057c');
    expect(normaliseFingerprint(undefined)).toBe('');
  });

  it('formats stored hex as colon-separated uppercase pairs', () => {
    expect(formatFingerprint('e0d9057c')).toBe('E0:D9:05:7C');
    expect(formatFingerprint('')).toBe('');
  });

  it('hashes a PEM certificate to the same SHA-256 fingerprint node reports', () => {
    const pem = readFileSync(CERT_PATH, 'utf8');
    const expected = normaliseFingerprint(new X509Certificate(pem).fingerprint256);
    expect(fingerprintFromPem(pem)).toBe(expected);
    expect(fingerprintFromPem(pem)).toHaveLength(64);
  });

  it('accepts a bare base64 body as well as a full PEM document', () => {
    const pem = readFileSync(CERT_PATH, 'utf8');
    const body = pem.replace(/-----[^-]+-----/g, '');
    expect(fingerprintFromPem(body)).toBe(fingerprintFromPem(pem));
  });
});

describe('trust store', () => {
  it('starts empty and persists a remembered certificate', () => {
    expect(loadTrustStore(dir).origins).toEqual({});
    const store = rememberCertificate(emptyTrustStore(), 'https://127.0.0.1:18443', info(), new Date('2026-12-12T00:00:00Z'));
    expect(saveTrustStore(dir, store)).toBe(true);

    const reloaded = loadTrustStore(dir);
    expect(trustedFingerprint(reloaded, 'https://127.0.0.1:18443')).toBe('aa'.repeat(32));
    expect(reloaded.origins['https://127.0.0.1:18443']?.trustedAt).toBe('2026-12-12T00:00:00.000Z');
  });

  it('keeps origins independent and replaces a changed fingerprint', () => {
    let store = rememberCertificate(emptyTrustStore(), 'https://a:1', info({ fingerprint256: 'aa'.repeat(32) }));
    store = rememberCertificate(store, 'https://b:2', info({ fingerprint256: 'bb'.repeat(32) }));
    store = rememberCertificate(store, 'https://a:1', info({ fingerprint256: 'cc'.repeat(32) }));
    expect(trustedFingerprint(store, 'https://a:1')).toBe('cc'.repeat(32));
    expect(trustedFingerprint(store, 'https://b:2')).toBe('bb'.repeat(32));
    expect(trustedFingerprint(store, 'https://c:3')).toBeNull();
  });

  it('forgets one origin without touching others', () => {
    let store = rememberCertificate(emptyTrustStore(), 'https://a:1', info());
    store = rememberCertificate(store, 'https://b:2', info());
    store = forgetCertificate(store, 'https://a:1');
    expect(trustedFingerprint(store, 'https://a:1')).toBeNull();
    expect(trustedFingerprint(store, 'https://b:2')).toBe('aa'.repeat(32));
  });

  it('lists certificates newest first with their origin', () => {
    let store = rememberCertificate(emptyTrustStore(), 'https://a:1', info({ fingerprint256: 'aa'.repeat(32) }), new Date('2026-01-01T00:00:00Z'));
    store = rememberCertificate(store, 'https://b:2', info({ fingerprint256: 'bb'.repeat(32) }), new Date('2026-05-01T00:00:00Z'));
    const rows = listCertificates(store);
    expect(rows.map((row) => row.origin)).toEqual(['https://b:2', 'https://a:1']);
    expect(rows[0]?.fingerprint256).toBe('bb'.repeat(32));
    expect(listCertificates(emptyTrustStore())).toEqual([]);
  });

  it('falls back to an empty store for malformed files', () => {
    writeFileSync(trustFilePath(dir), '{not json', 'utf8');
    expect(loadTrustStore(dir).origins).toEqual({});
    writeFileSync(trustFilePath(dir), JSON.stringify({ version: 1, origins: { 'x': { fingerprint256: 42 } } }), 'utf8');
    expect(loadTrustStore(dir).origins).toEqual({});
  });

  it('shows certificates accepted while the store rejects writes', () => {
    const session = new Map<string, TrustedCertificate>();
    const accepted = rememberCertificate(emptyTrustStore(), 'https://lab:18443', info());
    session.set('https://lab:18443', accepted.origins['https://lab:18443']!);

    const merged = mergeSessionTrust(emptyTrustStore(), session);
    expect(trustedFingerprint(merged, 'https://lab:18443')).toBe('aa'.repeat(32));
    expect(listCertificates(merged).map((row) => row.origin)).toEqual(['https://lab:18443']);
    // The in-memory copy never leaks into the persisted store.
    expect(loadTrustStore(dir).origins).toEqual({});
  });

  it('prefers this run\'s decision over a stale persisted fingerprint', () => {
    const persisted = rememberCertificate(
      emptyTrustStore(),
      'https://lab:18443',
      info({ fingerprint256: '11'.repeat(32) }),
    );
    const session = new Map<string, TrustedCertificate>([
      ['https://lab:18443', rememberCertificate(emptyTrustStore(), 'https://lab:18443', info()).origins['https://lab:18443']!],
    ]);
    expect(trustedFingerprint(mergeSessionTrust(persisted, session), 'https://lab:18443')).toBe(
      'aa'.repeat(32),
    );
    expect(mergeSessionTrust(persisted, new Map())).toBe(persisted);
  });
});
