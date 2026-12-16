import { StringDecoder } from 'node:string_decoder';
import type { AppConfig, HostConfig } from '../config/config';
import { loadEffectiveSettings } from '../config/service';
import { hostToSshConnectConfig } from '../collect/collectors';
import { hostConnectionKey } from '../collect/runner-pool';
import { SshClient, type Ssh2ChannelLike } from '../collect/ssh-client';
import type { EventBus } from './event-bus';
import { liveCommand } from './live-probe';
import { parseFrame } from './telemetry';
import { containerCatalog, type ContainerCatalog } from './container-catalog';
import { LiveHealth } from './live-health';
import { captureEvidence, LiveStats } from './live-stats';
import { collectionCommitted } from './collection-revision';
import { buildDefaultAlertEngine } from './wiring';
import { listOpenAlertsForHost } from '../storage/alerts';
import { getLatestGpuInventoryByHost } from '../storage/inventory';
import { getHostSnapshot } from '../storage/hosts';
import { getOwnershipIndex } from './job-owner';

type Stream = Pick<Ssh2ChannelLike, 'on' | 'stderr' | 'close'>;
interface Connection {
  openStream(command: string): Promise<Stream>;
  close(): void;
}

/** Hard upper bound for one buffered frame (well above a full job+container frame). */
const MAX_FRAME_BYTES = 1 << 20;

interface Watch {
  key: string;
  retryAt: number;
  failures: number;
  started: number;
  last: number;
  health: LiveHealth;
  expected: number;
  nextInventory: number;
  stop?: () => void;
}

interface LiveOptions {
  stats?: LiveStats;
  interval: 1 | 5;
  hosts?: Set<string>;
  hasAlert?: (name: string) => boolean;
  gpuCount?: (name: string) => number | undefined;
  transition?: (name: string, state: 'lost' | 'restored') => Promise<void>;
  /** Container catalog the collector feeds with low-frequency docker snapshots. */
  catalog?: ContainerCatalog;
}

export function expectedGpuCount(db: import('better-sqlite3').Database, name: string): number | undefined {
  const inventory = getLatestGpuInventoryByHost(db, [name]).get(name);
  if (inventory) return inventory.items.length;
  const snapshot = getHostSnapshot(db, name);
  const cards = snapshot?.metrics?.gpu_summary;
  if (snapshot?.success && Array.isArray(cards) && cards.length) return cards.length;
  return undefined;
}

export function collectLive(
  config: Pick<AppConfig, 'servers'>,
  bus: EventBus,
  connect: (host: HostConfig) => Connection,
  options: LiveOptions,
): () => void {
  const watches = new Map<string, Watch>();
  const command = liveCommand(options.interval);
  const catalog = options.catalog ?? containerCatalog;
  const start = async (host: HostConfig, watch: Watch) => {
    let active = true;
    let client: Connection | undefined;
    let channel: Stream | undefined;
    watch.started = Date.now();
    options.stats?.connect(host.name, watch.started, options.interval * 1000);
    watch.last = 0;
    const stop = () => {
      if (!active) return;
      active = false;
      watch.stop = undefined;
      watch.retryAt = Date.now() + Math.min(300_000, 5000 * 2 ** Math.min(watch.failures++, 6));
      try { channel?.close(); } catch {}
      client?.close();
    };
    watch.stop = stop;
    try {
      client = connect(host);
      channel = await client.openStream(command);
      channel.on('error', stop);
      channel.on('close', stop);
      channel.on('end', stop);
      channel.stderr.on('data', () => {});
      if (!active) {
        channel.close();
        client.close();
        return;
      }
      let pending = '';
      const decoder = new StringDecoder('utf8');
      channel.on('data', (chunk: Buffer) => {
        if (!active) return;
        pending += decoder.write(chunk);
        // A full 1024-job frame plus a container snapshot can legitimately
        // exceed the old 256 KiB guard. Keep a generous hard cap so a runaway
        // agent cannot exhaust memory, but drop the oversized buffer instead of
        // tearing down the whole SSH stream.
        if (pending.length > MAX_FRAME_BYTES) {
          pending = '';
          console.warn('[live] dropped an oversized telemetry frame');
          return;
        }
        const lines = pending.split('\n');
        pending = lines.pop()!;
        for (const line of lines) {
          if (!line.startsWith('{')) continue;
          try {
            const frame = parseFrame(line);
            // Container data is a low-frequency side channel: feed the catalog,
            // then drop it so it is never retained in the 600-point window.
            if (frame.containers) {
              catalog.update(host.name, frame.containers);
              delete frame.containers;
            }
            const sample = bus.live.append(host.name, frame);
            if (!watch.last || sample.seq === 60 || sample.seq % 600 === 0) {
              console.info(`[live] source=${sample.source} gpu=${sample.gpus.length} interval=${sample.interval_ms}ms seq=${sample.seq} quality=${sample.quality} points=${bus.live.history(host.name).length}`);
            }
            watch.last = sample.received_at;
            if (watch.last - watch.started >= 30000) watch.failures = 0;
            bus.publish({ type: 'telemetry', sample });
            options.stats?.observe(sample, watch.expected);
          } catch {
            continue;
          }
        }
      });
    } catch {
      if (!active) client?.close();
      stop();
    }
  };
  const reconcile = () => {
    const now = Date.now();
    const latest = new Map(bus.live.latest(now).map(sample => [sample.host, sample]));
    const hosts = new Map((config.servers ?? []).filter(host => !options.hosts || options.hosts.has(host.name))
      .map(host => [host.name, { host, key: hostConnectionKey(host) }]));
    let connecting = 0;
    for (const [name, watch] of watches) {
      if (hosts.get(name)?.key !== watch.key) {
        watch.stop?.();
        bus.live.remove(name);
        catalog.remove(name);
        options.stats?.detach(name);
        watches.delete(name);
        continue;
      }
      if (now - (watch.last || watch.started) > 25_000) watch.stop?.();
      if (watch.stop && !watch.last) connecting++;
      const point = latest.get(name);
      if (now >= watch.nextInventory) {
        watch.expected = options.gpuCount?.(name) ?? watch.expected;
        watch.nextInventory = now + 60_000;
      }
      const healthy = !!point && now - point.received_at <= point.interval_ms * 3 && point.quality !== 'error'
        && point.cpu != null && point.memory != null && point.gpus.length >= watch.expected
        && point.gpus.every(gpu => gpu.total_mb != null && gpu.used_mb != null)
        && (point.source === 'proc' || point.gpus.length > 0);
      const transition = watch.health.observe(healthy, now);
      if (transition) void options.transition?.(name, transition).catch(() => console.warn('[live] alert update failed'));
    }
    for (const [name, { host, key }] of hosts) {
      if (connecting >= 4) break;
      const watch: Watch = watches.get(name) ?? {
        key, failures: 0, retryAt: 0, started: 0, last: 0, expected: options.gpuCount?.(name) ?? 0, nextInventory: now + 60_000,
        health: new LiveHealth(options.hasAlert?.(name) ?? false),
      };
      if (watch.stop || now < watch.retryAt) continue;
      watches.set(name, watch);
      connecting++;
      void start(host, watch);
    }
  };
  const timer = setInterval(reconcile, 1000);
  timer.unref?.();
  reconcile();
  return () => {
    clearInterval(timer);
    for (const [name, watch] of watches) {
      watch.stop?.();
      bus.live.remove(name);
      catalog.remove(name);
    }
    watches.clear();
  };
}

export function startLiveCollector(db: import('better-sqlite3').Database, config: AppConfig, bus: EventBus): () => void {
  if (process.env.SERVERMONITOR_REALTIME === '0') return () => {};
  const names = process.env.SERVERMONITOR_REALTIME_HOSTS?.split(',').map(name => name.trim()).filter(Boolean);
  const stats = new LiveStats(db, getOwnershipIndex(db));
  const flush = () => {
    try { stats.flush(); } catch (error) { console.warn('[live] statistics unavailable', error); }
  };
  const timer = setInterval(flush, 30000);
  timer.unref();
  const stop = collectLive(config, bus, host => {
    const ssh = loadEffectiveSettings(db).ssh ?? {};
    const policy = typeof ssh.host_key_policy === 'string' ? ssh.host_key_policy : undefined;
    return new SshClient(hostToSshConnectConfig(host, Number(ssh.connect_timeout) || 10, policy));
  }, {
    stats,
    interval: process.env.SERVERMONITOR_REALTIME === '5' ? 5 : 1,
    hosts: names?.length ? new Set(names) : undefined,
    hasAlert: name => listOpenAlertsForHost(db, name, { category: 'telemetry' }).length > 0,
    gpuCount: name => expectedGpuCount(db, name),
    async transition(name, state) {
      const settings = loadEffectiveSettings(db);
      const engine = await buildDefaultAlertEngine(db, config, settings);
      if (!engine) return;
      if (state === 'lost') {
        await engine.process([{
          host_name: name, category: 'telemetry', severity: 'warning', title: '实时采样持续缺失',
          message: '已连续一分钟未收到完整采样，请检查实时连接、GPU 数量和驱动状态。',
          fingerprint: `telemetry:${name}:missing`, reasons: ['missing_samples'],
        }]);
        captureEvidence(db, bus.live, name, `telemetry:${name}:missing`);
      } else {
        await engine.resolve?.(name, 'telemetry', { notify: settings.alerts?.notify_on_recovery !== false });
      }
      collectionCommitted(db);
      bus.publish({ type: 'alert', host: name, category: 'telemetry', state });
    },
  });
  return () => { clearInterval(timer); stop(); flush(); };
}
