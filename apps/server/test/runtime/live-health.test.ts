import { describe, expect, it } from 'vitest';
import { LiveHealth } from '../../src/runtime/live-health';

describe('live channel quality alerts', () => {
  it('ignores short interruptions, emits once after a minute, and waits for sustained recovery', () => {
    const health = new LiveHealth(false);
    expect(health.observe(false, 0)).toBeUndefined();
    expect(health.observe(true, 59_000)).toBeUndefined();
    expect(health.observe(false, 60_000)).toBeUndefined();
    expect(health.observe(false, 120_000)).toBe('lost');
    expect(health.observe(false, 180_000)).toBeUndefined();
    expect(health.observe(true, 181_000)).toBeUndefined();
    expect(health.observe(false, 210_000)).toBeUndefined();
    expect(health.observe(true, 211_000)).toBeUndefined();
    expect(health.observe(true, 241_000)).toBe('restored');
    expect(health.observe(true, 250_000)).toBeUndefined();
  });

  it('resumes an open incident after restart without notifying again', () => {
    const health = new LiveHealth(true);
    expect(health.observe(false, 0)).toBeUndefined();
    expect(health.observe(false, 70_000)).toBeUndefined();
    expect(health.observe(true, 71_000)).toBeUndefined();
    expect(health.observe(true, 101_000)).toBe('restored');
  });
});
