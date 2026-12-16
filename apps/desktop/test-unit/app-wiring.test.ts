import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { UsersView } from '../src/renderer/views/UsersView';
import { ContainerBindings, ContainerClaimsReview } from '../src/renderer/views/ContainerBindings';
import { GpuProcessPanel } from '../src/renderer/views/GpuProcessPanel';
import { MemberWall } from '../src/renderer/views/MemberWall';
import { MyContainersView } from '../src/renderer/views/MyContainersView';

// A thin smoke test: the container-ownership wiring pulls the whole view tree
// (App → AdminHome → MonitorWall → GpuMatrix → GpuProcessPanel and the server
// users screen), so importing every entry point catches broken exports early.
describe('container ownership wiring', () => {
  it('exposes every ownership entry point', () => {
    expect(typeof UsersView).toBe('function');
    expect(typeof ContainerBindings).toBe('function');
    expect(typeof ContainerClaimsReview).toBe('function');
    expect(typeof GpuProcessPanel).toBe('function');
    expect(typeof MemberWall).toBe('function');
    expect(typeof MyContainersView).toBe('function');
  });

  it('allows xterm injected theme styles in the renderer CSP', () => {
    // xterm.js DOM renderer creates a <style> tag at runtime; a style-src
    // without 'unsafe-inline' blocks it and leaves dark text on the dark
    // terminal background (unreadable). Keep the allowance pinned by a test.
    const html = readFileSync(path.join(__dirname, '../src/renderer/index.html'), 'utf8');
    expect(html).toContain("style-src 'self' 'unsafe-inline'");
  });
});
