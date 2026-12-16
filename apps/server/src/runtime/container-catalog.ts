/**
 * Per-host Docker container catalog.
 *
 * The live probe reads the *running* container list on the remote host at a low
 * frequency (at most once a minute) and includes it in the telemetry frame. The
 * collector feeds that snapshot into this catalog so that request handlers can
 * resolve a container id to a name without any per-request SSH round trip.
 *
 * Only facts observed by the probe are stored here: the full 64-hex container
 * id and the container name. Attribution (which laboratory member owns the
 * container) is resolved separately from the audited binding table; the catalog
 * never infers ownership from a name, image or account.
 *
 * A failed docker query keeps the last successful list and marks it stale
 * (`quality: 'error'` / `'unsupported'`). A host that has never been observed
 * returns `undefined`, never an empty "all clear" list.
 */

/** One container observed running on a host. */
export interface ContainerEntry {
  /** Full 64-hex container id (lowercase). */
  id: string;
  /** Human-readable container name. */
  name: string;
}

export type ContainerQuality = 'ok' | 'error' | 'unsupported';

/** A low-frequency snapshot of the running containers on one host. */
export interface ContainerSnapshot {
  /** Stable machine instance hash; empty when the probe could not read it. */
  instance: string;
  /** Probe clock (ms). For `error` this stays at the last successful sample. */
  sampled_at: number;
  quality: ContainerQuality;
  containers: ContainerEntry[];
}

const CONTAINER_ID_RE = /^[0-9a-f]{64}$/;

/** Upper bound on containers tracked per host (guards against pathological hosts). */
const MAX_CONTAINERS = 2048;

/**
 * Validate and normalize a raw `containers` block from a telemetry frame.
 * Returns `undefined` for anything malformed so a broken probe cannot corrupt
 * the last good snapshot.
 */
export function parseContainerSnapshot(raw: unknown): ContainerSnapshot | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  const quality = source.quality;
  if (quality !== 'ok' && quality !== 'error' && quality !== 'unsupported') return undefined;
  const sampled = source.sampled_at;
  const sampled_at = typeof sampled === 'number' && Number.isFinite(sampled) && sampled >= 0
    ? Math.trunc(sampled) : 0;
  const instance = typeof source.instance === 'string' ? source.instance.slice(0, 128) : '';
  const list = Array.isArray(source.containers) ? source.containers : [];
  const containers: ContainerEntry[] = [];
  for (const item of list.slice(0, MAX_CONTAINERS)) {
    if (item === null || typeof item !== 'object') continue;
    const id = typeof (item as Record<string, unknown>).id === 'string'
      ? String((item as Record<string, unknown>).id).trim().toLowerCase() : '';
    const name = typeof (item as Record<string, unknown>).name === 'string'
      ? String((item as Record<string, unknown>).name).trim().slice(0, 128) : '';
    if (!CONTAINER_ID_RE.test(id) || !name) continue;
    containers.push({ id, name });
  }
  return { instance, sampled_at, quality, containers };
}

/** In-memory catalog keyed by host name. */
export class ContainerCatalog {
  private readonly byHost = new Map<string, ContainerSnapshot>();

  /**
   * Record a snapshot. Successful samples replace the list; failures keep the
   * last good container list (and its sample time) but downgrade the quality so
   * callers can show "stale"/"unsupported" instead of pretending it is fresh.
   */
  update(host: string, snapshot: ContainerSnapshot): void {
    if (!host) return;
    if (snapshot.quality === 'ok') {
      this.byHost.set(host, { ...snapshot, containers: [...snapshot.containers] });
      return;
    }
    const previous = this.byHost.get(host);
    // A different machine instance means the host was reinstalled/replaced; the
    // old container list must not be carried over under the new identity.
    const sameInstance = !previous || !previous.instance || !snapshot.instance
      || previous.instance === snapshot.instance;
    if (previous && previous.containers.length > 0 && sameInstance) {
      this.byHost.set(host, {
        instance: snapshot.instance || previous.instance,
        sampled_at: previous.sampled_at,
        quality: snapshot.quality,
        containers: previous.containers,
      });
      return;
    }
    this.byHost.set(host, { ...snapshot, containers: [] });
  }

  get(host: string): ContainerSnapshot | undefined {
    return this.byHost.get(host);
  }

  remove(host: string): void {
    this.byHost.delete(host);
  }

  clear(): void {
    this.byHost.clear();
  }
}

/** Process-wide catalog shared by the collector and request handlers. */
export const containerCatalog = new ContainerCatalog();

/**
 * Latest snapshot for a host, or `undefined` when the host has never reported
 * container data. This is the contract exported for the container routes.
 */
export function getContainerSnapshot(host: string): ContainerSnapshot | undefined {
  return containerCatalog.get(host);
}
