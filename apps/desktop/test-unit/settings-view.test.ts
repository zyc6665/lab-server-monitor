/** Settings panel helpers: fingerprint display formatting. */
import { describe, expect, it } from 'vitest';

import { displayFingerprint } from '../src/renderer/views/SettingsView';

describe('settings certificate display', () => {
  it('formats a stored hex fingerprint as uppercase colon pairs', () => {
    expect(displayFingerprint('6c98de52f3e7869b')).toBe('6C:98:DE:52:F3:E7:86:9B');
    expect(displayFingerprint('aa'.repeat(16))).toBe(
      'AA:AA:AA:AA:AA:AA:AA:AA AA:AA:AA:AA:AA:AA:AA:AA',
    );
  });

  it('tolerates an already separated fingerprint and empty input', () => {
    expect(displayFingerprint('AA:BB:CC')).toBe('AA:BB:CC');
    expect(displayFingerprint('')).toBe('');
  });
});
