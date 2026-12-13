import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { StoredCookie } from './api-client';

type Vault = {
  isEncryptionAvailable(): boolean;
  encryptString(text: string): Buffer;
  decryptString(data: Buffer): string;
  getSelectedStorageBackend?(): string;
};

export const LAB_SERVER = 'https://202.119.189.234:18443';
export const SESSION_COOKIE = 'servermonitor_session';

/** Persist only an explicitly requested, expiring session for one HTTPS server. */
export class RememberedSession {
  private readonly file: string;
  constructor(dir: string, private readonly vault: Vault) {
    this.file = dir ? path.join(dir, 'login-session.bin') : '';
  }

  available(url: string): boolean {
    try {
      return !!this.file && new URL(url).protocol === 'https:' && this.vault.isEncryptionAvailable()
        && (process.platform !== 'linux' || this.vault.getSelectedStorageBackend?.() !== 'basic_text');
    } catch { return false; }
  }

  clear(): boolean {
    if (!this.file) return true;
    try {
      rmSync(this.file, { force: true });
      return true;
    } catch { return false; }
  }

  save(url: string, cookie: StoredCookie | undefined): boolean {
    if (!this.available(url) || cookie?.name !== SESSION_COOKIE || !cookie.value || /[;\r\n]/.test(cookie.value) || !cookie.expiresAt || cookie.expiresAt <= Date.now()) return false;
    const tmp = this.file + '.tmp';
    try {
      const data = this.vault.encryptString(JSON.stringify({ url, cookie }));
      writeFileSync(tmp, data, { mode: 0o600 });
      renameSync(tmp, this.file);
      return true;
    } catch { return false; }
    finally { try { rmSync(tmp, { force: true }); } catch { /* already closed */ } }
  }

  restore(url: string): StoredCookie | null {
    if (!this.available(url)) return null;
    try {
      const data = JSON.parse(this.vault.decryptString(readFileSync(this.file)));
      const cookie = data?.cookie as StoredCookie | undefined;
      if (data.url !== url || cookie?.name !== SESSION_COOKIE || typeof cookie.value !== 'string' ||
          !cookie.value || /[;\r\n]/.test(cookie.value) || typeof cookie.expiresAt !== 'number' || cookie.expiresAt <= Date.now()) return null;
      return cookie;
    } catch { return null; }
  }
}
