import { describe, expect, it } from 'vitest';
import { ContainerCatalog, parseContainerSnapshot } from '../../src/runtime/container-catalog';

const id = 'a'.repeat(64);

describe('container catalog', () => {
  it('validates raw snapshots and drops malformed ids', () => {
    expect(parseContainerSnapshot(null)).toBeUndefined();
    expect(parseContainerSnapshot({ quality: 'weird' })).toBeUndefined();
    const parsed = parseContainerSnapshot({
      instance: 'inst', sampled_at: 12, quality: 'ok',
      containers: [{ id: id.toUpperCase(), name: 'web' }, { id: 'zz', name: 'bad' }, { id, name: '' }],
    });
    expect(parsed).toMatchObject({ instance: 'inst', sampled_at: 12, quality: 'ok' });
    expect(parsed!.containers).toEqual([{ id, name: 'web' }]);
  });

  it('keeps the last good list and sample time on failure but downgrades quality', () => {
    const catalog = new ContainerCatalog();
    expect(catalog.get('lab')).toBeUndefined();
    catalog.update('lab', { instance: 'inst', sampled_at: 100, quality: 'ok', containers: [{ id, name: 'web' }] });
    catalog.update('lab', { instance: 'inst', sampled_at: 200, quality: 'error', containers: [] });
    expect(catalog.get('lab')).toMatchObject({ sampled_at: 100, quality: 'error', containers: [{ id, name: 'web' }] });
    catalog.update('lab', { instance: 'inst', sampled_at: 300, quality: 'ok', containers: [] });
    expect(catalog.get('lab')).toMatchObject({ sampled_at: 300, quality: 'ok', containers: [] });
    catalog.remove('lab');
    expect(catalog.get('lab')).toBeUndefined();
  });

  it('clears the stale list when the machine instance changes', () => {
    const catalog = new ContainerCatalog();
    catalog.update('lab', { instance: 'old', sampled_at: 10, quality: 'ok', containers: [{ id, name: 'web' }] });
    catalog.update('lab', { instance: 'new', sampled_at: 20, quality: 'error', containers: [] });
    expect(catalog.get('lab')).toMatchObject({ instance: 'new', quality: 'error', containers: [] });
  });
});
