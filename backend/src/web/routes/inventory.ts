/** Inventory page + drift API (`/inventory`, `/api/inventory`). */
import type { Express } from 'express';

import { getFleetInventory, getInventoryBatches } from '../../storage/inventory';
import { createTemplating, type Templating } from '../templating';
import { ENDPOINTS } from './registry';

type SqliteDatabase = import('better-sqlite3').Database;

export interface InventoryRouteDeps {
  db: SqliteDatabase;
  templating?: Templating;
  appVersion?: string;
}

function routePath(template: string): string {
  return template.replace('{host_name}', ':host_name');
}

export function registerInventoryRoutes(app: Express, deps: InventoryRouteDeps): void {
  const db = deps.db;
  const templating = deps.templating ?? createTemplating({ appVersion: deps.appVersion });

  app.get(ENDPOINTS.inventory_page, (_req, res) => {
    templating.renderPage(res, 'inventory.html', { active_page: 'inventory' });
  });

  app.get(ENDPOINTS.api_inventory, (_req, res) => {
    res.json({ hosts: getFleetInventory(db) });
  });

  app.get(routePath(ENDPOINTS.api_inventory_host), (req, res) => {
    const hostName = String(req.params.host_name);
    const batches = getInventoryBatches(db, hostName, 10);
    if (batches.length === 0) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.json({ host_name: hostName, latest: batches[0], batches });
  });
}
