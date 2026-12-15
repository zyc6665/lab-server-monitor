import path from 'node:path';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { resolveIconPath } from '../src/main/icon';

const exists = (paths: string[]) => (p: string) => paths.includes(p);

it('shares the large brand image with the multi-resolution Windows icon', () => {
  const icon = readFileSync(path.join(__dirname, '../build/icon.ico'));
  const png = readFileSync(path.join(__dirname, '../src/renderer/liaolab.png'));
  const sizes = Array.from({ length: icon.readUInt16LE(4) }, (_, index) => {
    const entry = 6 + index * 16;
    const size = icon[entry] || 256;
    const offset = icon.readUInt32LE(entry + 12);
    expect(icon[entry + 1] || 256).toBe(size);
    if (size === 256) expect(icon.subarray(offset, offset + icon.readUInt32LE(entry + 8)).equals(png)).toBe(true);
    return size;
  });
  expect(sizes).toEqual(expect.arrayContaining([16, 20, 24, 32, 40, 48, 64, 128, 256]));
});

describe('resolveIconPath', () => {
  it('uses resourcesPath/icon.ico when packaged', () => {
    const packagedIcon = path.join('C:/app/resources', 'icon.ico');
    const p = resolveIconPath({
      packaged: true,
      dirname: 'C:/app/dist',
      resourcesPath: 'C:/app/resources',
      exists: exists([packagedIcon]),
    });
    expect(p).toBe(packagedIcon);
  });

  it('uses build/icon.ico in development', () => {
    const devIcon = path.join('D:/repo/desktop/build', 'icon.ico');
    const p = resolveIconPath({
      packaged: false,
      dirname: 'D:/repo/desktop/dist',
      resourcesPath: 'D:/repo/desktop/node_modules/electron/dist/resources',
      exists: exists([devIcon]),
    });
    expect(p).toBe(devIcon);
  });

  it('returns null when the icon is missing', () => {
    expect(
      resolveIconPath({ packaged: true, dirname: '/a', resourcesPath: '/a/r', exists: () => false }),
    ).toBeNull();
  });
});
