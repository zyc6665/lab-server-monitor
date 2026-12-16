import { describe, expect, it } from 'vitest';
import { UsersView } from '../src/renderer/views/UsersView';
import { ContainerBindings, ContainerClaimsReview } from '../src/renderer/views/ContainerBindings';
import { GpuProcessPanel } from '../src/renderer/views/GpuProcessPanel';

// A thin smoke test: the container-ownership wiring pulls the whole view tree
// (App → AdminHome → MonitorWall → GpuMatrix → GpuProcessPanel and the server
// users screen), so importing every entry point catches broken exports early.
describe('container ownership wiring', () => {
  it('exposes every ownership entry point', () => {
    expect(typeof UsersView).toBe('function');
    expect(typeof ContainerBindings).toBe('function');
    expect(typeof ContainerClaimsReview).toBe('function');
    expect(typeof GpuProcessPanel).toBe('function');
  });
});
