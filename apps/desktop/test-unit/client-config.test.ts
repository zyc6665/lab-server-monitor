import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  ClientConfigError,
  clearClientConfig,
  clientConfigPath,
  readClientConfig,
  writeClientConfig,
} from '../src/main/client-config';

let dir = '';

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'sm-client-config-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('client config', () => {
  it('returns null before the first run', () => {
    expect(readClientConfig(dir)).toBeNull();
  });

  it('writes a normalised server URL and reads it back', () => {
    expect(writeClientConfig(dir, 'http://192.168.1.10:8080/')).toEqual({
      serverUrl: 'http://192.168.1.10:8080',
    });
    expect(readClientConfig(dir)).toEqual({ serverUrl: 'http://192.168.1.10:8080' });
    expect(readFileSync(clientConfigPath(dir), 'utf8')).toContain('192.168.1.10');
  });

  it('rejects invalid addresses instead of persisting them', () => {
    expect(() => writeClientConfig(dir, 'file:///etc/passwd')).toThrow(ClientConfigError);
    expect(readClientConfig(dir)).toBeNull();
  });

  it('reports malformed JSON and invalid saved URLs', () => {
    writeFileSync(clientConfigPath(dir), '{not json', 'utf8');
    expect(() => readClientConfig(dir)).toThrow(ClientConfigError);

    writeFileSync(clientConfigPath(dir), JSON.stringify({ serverUrl: 'https://host/team' }), 'utf8');
    expect(() => readClientConfig(dir)).toThrow(/serverUrl/);
  });

  it('clears the saved config', () => {
    writeClientConfig(dir, 'https://mon.example.com');
    clearClientConfig(dir);
    expect(readClientConfig(dir)).toBeNull();
  });
});
