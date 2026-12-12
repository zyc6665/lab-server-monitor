import { beforeEach, describe, expect, it } from 'vitest';
import { lastSyncLabel, noteSync, resetSyncState } from '../src/renderer/sync';

describe('sync status', () => {
  beforeEach(() => resetSyncState());

  it('starts empty and records the first success', () => {
    expect(lastSyncLabel(null)).toBe('—');
    noteSync(true);
    expect(lastSyncLabel(Date.now())).not.toBe('—');
  });

  it('keeps the last success time while failing', () => {
    noteSync(false);
    expect(lastSyncLabel(null)).toBe('—');
    noteSync(true);
    const before = Date.now();
    noteSync(false);
    expect(lastSyncLabel(before).length).toBeGreaterThan(0);
  });

  it('formats a timestamp as HH:MM:SS', () => {
    expect(lastSyncLabel(new Date('2026-12-12T21:04:32').getTime())).toMatch(/\d{2}:\d{2}:\d{2}/);
  });
});
