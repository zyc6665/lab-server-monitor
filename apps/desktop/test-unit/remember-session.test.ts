import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CookieJar } from '../src/main/api-client';
import { RememberedSession, SESSION_COOKIE } from '../src/main/remember-session';
import { ServerSession } from '../src/main/server-session';
import { formatNumber, formatPercent, formatBytes } from '../src/renderer/bridge';

const url = 'https://lab.example.org:8443';
const directories: string[] = [];
const vault = {
  isEncryptionAvailable: () => true,
  encryptString: (text: string) => Buffer.from(text).reverse(),
  decryptString: (bytes: Buffer) => Buffer.from(bytes).reverse().toString(),
};
function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), 'll-login-'));
  directories.push(dir);
  const store = new RememberedSession(dir, vault);
  const jar = new CookieJar();
  jar.setFromResponse([`${SESSION_COOKIE}=demo-value; Max-Age=60; Secure; HttpOnly`]);
  return { store, dir, cookie: jar.get(SESSION_COOKIE)! };
}

afterEach(() => {
  vi.useRealTimers();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('device login state', () => {
  it('persists only the encrypted session and binds it to the selected server', () => {
    const { store, dir, cookie } = setup();
    expect(store.restore(url)).toBeNull();
    expect(store.save(url, cookie)).toBe(true);
    expect(readFileSync(path.join(dir, 'login-session.bin')).includes(cookie.value)).toBe(false);
    expect(store.restore(url + '3')).toBeNull();
    const next = new ServerSession(url);
    next.restoreLogin(new RememberedSession(dir, vault).restore(url)!);
    expect(next.loginCookie).toEqual(cookie);
    expect(next.identityCache).toBeNull();
    expect(store.clear()).toBe(true);
    expect(store.restore(url)).toBeNull();
  });

  it('rejects insecure connections, missing secure storage and browser session cookies', () => {
    const { store, dir, cookie } = setup();
    expect(store.save('http://lab.example.org', cookie)).toBe(false);
    expect(store.save(url, { ...cookie, expiresAt: null })).toBe(false);
    expect(store.save(url, { ...cookie, name: 'other' })).toBe(false);
    expect(store.save(url, { ...cookie, value: 'invalid;value' })).toBe(false);
    expect(new RememberedSession('', vault).available(url)).toBe(false);
    const unavailable = new RememberedSession(dir, { ...vault, isEncryptionAvailable: () => false });
    expect(unavailable.save(url, cookie)).toBe(false);
    expect(store.restore(url)).toBeNull();
  });

  it('ignores expired and unreadable sessions', () => {
    vi.useFakeTimers();
    const { store, cookie, dir } = setup();
    expect(store.save(url, cookie)).toBe(true);
    vi.advanceTimersByTime(61_000);
    expect(store.restore(url)).toBeNull();
    expect(store.save(url, cookie)).toBe(false);
    writeFileSync(path.join(dir, 'login-session.bin'), 'broken');
    expect(store.restore(url)).toBeNull();
  });
});

describe('missing measurements', () => {
  it('distinguishes missing data from zero', () => {
    for (const format of [formatNumber, formatPercent, formatBytes]) {
      expect(format(null)).toBe('—');
      expect(format(undefined)).toBe('—');
      expect(format(0)).not.toBe('—');
    }
  });
});
