/**
 * SFTP file browser for the desktop terminal.
 *
 * Disabled by default (`ssh.sftp_enabled=false`) and additionally restricted to
 * the local desktop client, mirroring the SSH terminal gate. Every remote path
 * is resolved inside `ssh.sftp_root`; attempts to escape it are rejected.
 */
import { posix } from 'node:path';

import express, { type Express, type Request, type Response } from 'express';

import type { HostConfig } from '../../config/config';
import type { SftpSession } from '../../collect/ssh-client';
import { ENDPOINTS } from './registry';

export interface SftpSettings {
  enabled: boolean;
  root: string;
  maxBytes: number;
}

export interface SftpRouteDeps {
  currentServers: () => HostConfig[];
  settings: () => SftpSettings;
  /** Opens an SFTP session; production dials SSH, tests inject a fake. */
  openSession: (host: HostConfig) => Promise<SftpSession>;
  /** Desktop-loopback gate; defaults to allowing (the app-level gate runs first). */
  isAllowed?: (req: Request) => boolean;
}

export class SftpPathError extends Error {}

/** Resolves `input` relative to `root` and rejects anything outside it. */
export function resolveRemotePath(root: string, input: string): string {
  if (input.includes('\0')) {
    throw new SftpPathError('路径包含非法字符');
  }
  const base = posix.resolve(root || '/');
  const candidate = input.startsWith('/') ? posix.resolve(input) : posix.resolve(base, input);
  const within = base === '/' ? candidate.startsWith('/') : candidate === base || candidate.startsWith(`${base}/`);
  if (!within) {
    throw new SftpPathError('路径超出允许的根目录');
  }
  return candidate;
}

function allowed(req: Request, deps: SftpRouteDeps): boolean {
  return deps.isAllowed ? deps.isAllowed(req) : true;
}

function deny(res: Response): void {
  res.status(403).json({ error: 'forbidden', message: 'SFTP 仅限管理员或本机桌面客户端' });
}

function disabled(res: Response): void {
  res.status(403).json({ error: 'sftp_disabled', message: 'SFTP 文件管理未启用' });
}

function findHost(deps: SftpRouteDeps, value: unknown): HostConfig | null {
  const name = typeof value === 'string' ? value.trim() : '';
  return deps.currentServers().find((host) => host.name === name) ?? null;
}

export function registerSftpRoutes(app: Express, deps: SftpRouteDeps): void {
  const guard = (req: Request, res: Response): SftpSettings | null => {
    if (!allowed(req, deps)) {
      deny(res);
      return null;
    }
    const settings = deps.settings();
    if (!settings.enabled) {
      disabled(res);
      return null;
    }
    return settings;
  };

  app.get(ENDPOINTS.api_sftp_list, async (req, res) => {
    const settings = guard(req, res);
    if (!settings) return;
    const host = findHost(deps, req.query.host);
    if (!host) {
      res.status(404).json({ error: 'host_not_found' });
      return;
    }
    let target: string;
    try {
      target = resolveRemotePath(settings.root, typeof req.query.path === 'string' ? req.query.path : '.');
    } catch (error) {
      res.status(400).json({ error: 'invalid_path', message: (error as Error).message });
      return;
    }
    const session = await deps.openSession(host);
    try {
      const entries = await session.list(target);
      res.json({ host: host.name, root: posix.resolve(settings.root || '/'), path: target, entries });
    } catch (error) {
      res.status(502).json({ error: 'sftp_error', message: error instanceof Error ? error.message : String(error) });
    } finally {
      session.close();
    }
  });

  app.get(ENDPOINTS.api_sftp_download, async (req, res) => {
    const settings = guard(req, res);
    if (!settings) return;
    const host = findHost(deps, req.query.host);
    if (!host) {
      res.status(404).json({ error: 'host_not_found' });
      return;
    }
    let target: string;
    try {
      target = resolveRemotePath(settings.root, typeof req.query.path === 'string' ? req.query.path : '');
    } catch (error) {
      res.status(400).json({ error: 'invalid_path', message: (error as Error).message });
      return;
    }
    const session = await deps.openSession(host);
    try {
      const stat = await session.stat(target);
      if (!stat || stat.directory) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      if (typeof stat.size === 'number' && stat.size > settings.maxBytes) {
        res.status(413).json({ error: 'file_too_large', max_bytes: settings.maxBytes });
        return;
      }
      const buffer = await session.readFile(target);
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', `attachment; filename="${posix.basename(target).replace(/"/g, '')}"`);
      res.send(buffer);
    } catch (error) {
      res.status(502).json({ error: 'sftp_error', message: error instanceof Error ? error.message : String(error) });
    } finally {
      session.close();
    }
  });

  app.post(
    ENDPOINTS.api_sftp_upload,
    express.raw({ type: 'application/octet-stream', limit: '32mb' }),
    async (req, res) => {
      const settings = guard(req, res);
      if (!settings) return;
      const host = findHost(deps, req.query.host);
      if (!host) {
        res.status(404).json({ error: 'host_not_found' });
        return;
      }
      let target: string;
      try {
        target = resolveRemotePath(settings.root, typeof req.query.path === 'string' ? req.query.path : '');
      } catch (error) {
        res.status(400).json({ error: 'invalid_path', message: (error as Error).message });
        return;
      }
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (body.length === 0) {
        res.status(400).json({ error: 'empty_file' });
        return;
      }
      if (body.length > settings.maxBytes) {
        res.status(413).json({ error: 'file_too_large', max_bytes: settings.maxBytes });
        return;
      }
      const session = await deps.openSession(host);
      try {
        await session.writeFile(target, body);
        res.json({ ok: true, path: target, size: body.length });
      } catch (error) {
        res.status(502).json({ error: 'sftp_error', message: error instanceof Error ? error.message : String(error) });
      } finally {
        session.close();
      }
    },
  );

  app.post(ENDPOINTS.api_sftp_mkdir, async (req, res) => {
    const settings = guard(req, res);
    if (!settings) return;
    const payload = (req.body ?? {}) as Record<string, unknown>;
    const host = findHost(deps, payload.host);
    if (!host) {
      res.status(404).json({ error: 'host_not_found' });
      return;
    }
    let target: string;
    try {
      target = resolveRemotePath(settings.root, typeof payload.path === 'string' ? payload.path : '');
    } catch (error) {
      res.status(400).json({ error: 'invalid_path', message: (error as Error).message });
      return;
    }
    const session = await deps.openSession(host);
    try {
      await session.mkdir(target);
      res.json({ ok: true, path: target });
    } catch (error) {
      res.status(502).json({ error: 'sftp_error', message: error instanceof Error ? error.message : String(error) });
    } finally {
      session.close();
    }
  });
}
