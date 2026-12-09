/** Read-only Slurm cluster view (`/slurm`, `/api/slurm`). */
import type { Express } from 'express';

import type { HostConfig } from '../../config/config';
import type { SlurmSnapshot } from '../../collect/slurm';
import { createTemplating, type Templating } from '../templating';
import { ENDPOINTS } from './registry';

export type SlurmProvider = (host: HostConfig) => Promise<SlurmSnapshot & { host_name: string }>;

export interface SlurmRouteDeps {
  templating?: Templating;
  appVersion?: string;
  currentServers: () => HostConfig[];
  slurm?: SlurmProvider | null;
}

interface CacheEntry {
  at: number;
  data: SlurmSnapshot & { host_name: string };
}

export function registerSlurmRoutes(app: Express, deps: SlurmRouteDeps): void {
  const templating = deps.templating ?? createTemplating({ appVersion: deps.appVersion });
  const cache = new Map<string, CacheEntry>();
  const TTL_MS = 15_000;

  app.get(ENDPOINTS.slurm_page, (_req, res) => {
    templating.renderPage(res, 'slurm.html', { active_page: 'slurm' });
  });

  app.get(ENDPOINTS.api_slurm, async (req, res) => {
    const servers = deps.currentServers();
    const requested = typeof req.query.host === 'string' ? req.query.host : '';
    const host = requested
      ? servers.find((server) => server.name === requested)
      : servers[0];
    if (!host) {
      res.status(404).json({ error: 'host_not_found' });
      return;
    }
    if (!deps.slurm) {
      res.status(503).json({ error: 'unavailable', message: 'Slurm 采集未配置' });
      return;
    }
    const cached = cache.get(host.name);
    if (cached && Date.now() - cached.at < TTL_MS) {
      res.json({ ...cached.data, cached: true, hosts: servers.map((server) => server.name) });
      return;
    }
    try {
      const data = await deps.slurm(host);
      cache.set(host.name, { at: Date.now(), data });
      res.json({ ...data, cached: false, hosts: servers.map((server) => server.name) });
    } catch (error) {
      res.status(502).json({
        error: 'slurm_unavailable',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });
}
