import { describe, expect, it } from 'vitest';
import { accountStateLabel, sizeLabel } from '../src/renderer/views/UsersView';

describe('users view helpers', () => {
  it('formats byte sizes and hides unreadable ones', () => {
    expect(sizeLabel(0)).toBe('0 B');
    expect(sizeLabel(5 * 1024 ** 3)).toBe('5.0 GB');
    expect(sizeLabel(null)).toBe('—');
    expect(sizeLabel(undefined)).toBe('—');
  });

  it('maps account states to labels and tones', () => {
    expect(accountStateLabel('present')).toEqual({ text: '正常', tone: 'ok' });
    expect(accountStateLabel('missing')).toEqual({ text: '已消失', tone: 'danger' });
    expect(accountStateLabel(null)).toEqual({ text: '—', tone: 'muted' });
  });
});
