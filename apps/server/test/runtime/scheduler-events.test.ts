import { afterEach, describe, expect, it } from 'vitest';

import type { ServerEvent } from '../../src/runtime/event-bus';
import { Scheduler, type ScheduledTask } from '../../src/runtime/scheduler';
import { openDatabase } from '../../src/storage/db';
import { initSchema } from '../../src/storage/schema';

let db: ReturnType<typeof openDatabase> | null = null;

afterEach(() => {
  db?.close();
  db = null;
});

function open(): ReturnType<typeof openDatabase> {
  const handle = openDatabase(':memory:');
  initSchema(handle);
  return handle;
}

function task(name: string, run: () => string | Promise<string>): ScheduledTask {
  return { name, intervalSeconds: 60, run };
}

describe('Scheduler event publishing', () => {
  it('publishes started and finished events with duration and run id', async () => {
    db = open();
    const events: ServerEvent[] = [];
    const scheduler = new Scheduler([task('collect', () => 'ok')], {
      db,
      tz: 'UTC',
      now: () => new Date('2026-01-01T00:00:00.000Z'),
      events: { publish: (event) => events.push(event) },
    });

    await scheduler.runPending();

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      type: 'task',
      name: 'collect',
      status: 'started',
      trigger: 'schedule',
      run_id: expect.any(Number),
    });
    expect(events[1]).toMatchObject({
      type: 'task',
      name: 'collect',
      status: 'finished',
      trigger: 'schedule',
      ok: true,
      duration_ms: 0,
      error: null,
    });
  });

  it('publishes a failed finish event without failing the scheduler', async () => {
    db = open();
    const events: ServerEvent[] = [];
    const scheduler = new Scheduler([
      task('collect', () => {
        throw new Error('boom');
      }),
    ], {
      db,
      tz: 'UTC',
      now: () => new Date('2026-01-01T00:00:00.000Z'),
      events: { publish: (event) => events.push(event) },
    });

    await expect(scheduler.runPending()).resolves.toEqual(['collect']);
    expect(events[1]).toMatchObject({ status: 'finished', ok: false, error: 'error: Error: boom' });
  });

  it('does not let a throwing event bus abort a run', async () => {
    db = open();
    const scheduler = new Scheduler([task('collect', () => 'ok')], {
      db,
      tz: 'UTC',
      events: {
        publish: () => {
          throw new Error('bus down');
        },
      },
    });

    await expect(scheduler.runPending()).resolves.toEqual(['collect']);
  });
});
