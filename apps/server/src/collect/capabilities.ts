/**
 * Per-host capability cache for optional collectors.
 *
 * Docker and NVIDIA tooling are absent on many lab machines. The batched
 * collector reports which commands exist, and this cache lets later cycles
 * omit those stages entirely instead of running failing commands every poll.
 * Entries are process-local and expire so newly installed tools are picked up.
 */
import type { HostConfig } from '../config/config';

export interface HostCapabilities {
  docker: boolean;
  nvidia: boolean;
}

interface CacheEntry {
  value: HostCapabilities;
  checkedAt: number;
}

/** Capabilities can change after an admin installs a package; recheck hourly. */
export const CAPABILITY_TTL_MS = 60 * 60 * 1000;

const cache = new Map<string, CacheEntry>();

function key(host: HostConfig): string {
  return `${host.name}\u0000${host.host}`;
}

/** Returns cached capabilities when fresh, otherwise null. */
export function cachedHostCapabilities(
  host: HostConfig,
  now = Date.now(),
): HostCapabilities | null {
  const entry = cache.get(key(host));
  if (!entry) return null;
  if (now - entry.checkedAt > CAPABILITY_TTL_MS) {
    cache.delete(key(host));
    return null;
  }
  return entry.value;
}

/** Stores capabilities reported by a batch run. */
export function rememberHostCapabilities(
  host: HostConfig,
  value: HostCapabilities,
  now = Date.now(),
): void {
  cache.set(key(host), { value, checkedAt: now });
}

/** Test seam: clear all cached capabilities. */
export function clearHostCapabilityCache(): void {
  cache.clear();
}
