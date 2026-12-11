/**
 * Authenticated SSE stream (`GET /api/events`).
 *
 * The route is intentionally thin: authentication / user-mode / scope gates
 * run before it, and {@link EventBus} owns fan-out and heartbeats. Events are
 * hints for the UI (task/collection progress); durable state remains in the
 * task, alert and collection tables.
 */
import type { Express } from 'express';

import type { EventBus } from '../../runtime/event-bus';
import { ENDPOINTS } from './registry';

export interface EventsRouteDeps {
  bus: EventBus;
}

export function registerEventsRoutes(app: Express, deps: EventsRouteDeps): void {
  app.get(ENDPOINTS.api_events, (req, res) => {
    if (deps.bus.full) {
      res.status(503).json({ error: 'too_many_event_clients' });
      return;
    }
    const unsubscribe = deps.bus.subscribe(res);
    req.on('close', unsubscribe);
  });
}
