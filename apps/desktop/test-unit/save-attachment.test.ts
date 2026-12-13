import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CookieJar } from '../src/main/api-client';
import { isExportKind, saveAttachment } from '../src/main/save-attachment';

describe('native downloads', () => {
  let server: Server;
  let base: string;
  let directory: string;
  let file: string;
  let jar: CookieJar;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'sm-download-'));
    file = join(directory, 'backup.db');
    await writeFile(file, 'original');
    jar = new CookieJar();
    jar.setFromResponse(['test=session; Path=/']);
    server = createServer();
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('missing port');
    base = 'http://127.0.0.1:' + addr.port;
  });
  afterEach(async () => {
    server.close();
    await rm(directory, { recursive: true, force: true });
  });
  it('allows only the named exports', () => {
    expect(['backup', 'mine', 'logs', 'config'].every(isExportKind)).toBe(true);
    for (const key of [null, '/api/hosts', '__proto__', 'constructor', 'toString']) expect(isExportKind(key)).toBe(false);
  });
  it('streams binary content unchanged with the session cookie', async () => {
    const bytes = Buffer.from([0, 254, 128, 255, 1, 10, 13]);
    server.on('request', (req, res) => {
      if (req.headers.cookie !== 'test=session' || req.url !== '/api/system/backup') { res.writeHead(403).end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename=server.db' });
      res.end(bytes);
    });
    await saveAttachment(base, jar, undefined, 'backup', file);
    expect(await readFile(file)).toEqual(bytes);
    expect(await readdir(directory)).toEqual(['backup.db']);
  });
  it.each(['login', 'redirect', 'interrupted', 'empty'])('keeps the old backup after %s', async mode => {
    let requests = 0;
    server.on('request', (_req, res) => {
      requests++;
      if (mode === 'login') { res.writeHead(200, { 'Content-Type': 'text/html' }).end('login'); return; }
      if (mode === 'redirect') { res.writeHead(302, { Location: '/login' }).end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment' });
      if (mode === 'empty') { res.end(); return; }
      res.write('partial');
      setTimeout(() => res.destroy(), 25);
    });
    await expect(saveAttachment(base, jar, undefined, 'backup', file)).rejects.toThrow();
    expect(requests).toBe(1);
    expect(await readFile(file, 'utf8')).toBe('original');
    expect(await readdir(directory)).toEqual(['backup.db']);
  });
});
