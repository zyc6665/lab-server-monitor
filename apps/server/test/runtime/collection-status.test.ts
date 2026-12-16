import { expect, it } from 'vitest';
import { CollectionStatusRegistry } from '../../src/runtime/collection-status';

it('starts a fresh clock after each completed or failed collection', () => {
  const registry = new CollectionStatusRegistry();
  registry.markRunning(['a', 'b'], new Date(0));
  registry.markDone(['a'], new Date(100));
  registry.markError(['b'], 'offline', new Date(100));
  registry.markRunning(['a', 'b'], new Date(200));
  for (const entry of Object.values(registry.snapshot())) {
    expect(entry).toMatchObject({
      state: 'running', started_at: new Date(200).toISOString(), finished_at: null, error: null,
    });
  }
});
