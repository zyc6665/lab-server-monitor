import express, { type Express } from 'express';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import * as path from 'node:path';

import { APP_VERSION } from './version';
import type { AppConfig } from './config/config';
import { createEventBus } from './runtime/event-bus';

type SqliteDatabase = import('better-sqlite3').Database;

/** Builds the Express app with the P0 system routes. */
export function createApp(): Express {
  const app = express();
  app.use(express.json());

  // Unauthenticated liveness probe for containers/systemd. Kept intentionally
  // minimal; the detailed /api/system/health stays behind login.
  app.get('/healthz', (_req, res) => {
    res.status(200).json({ status: 'ok', version: APP_VERSION });
  });

  app.get('/api/system/health', (_req, res) => {
    res.status(200).json({ status: 'ok', version: APP_VERSION });
  });

  return app;
}

export interface StartServerOptions {
  /** Port to bind; 0 (default) lets the OS pick a free port. */
  port?: number;
  /**
   * Interface to listen on. Defaults to loopback so the Electron-hosted backend
   * is never exposed by accident; headless deployments pass `0.0.0.0` or a
   * specific LAN address.
   */
  host?: string;
  /**
   * Optional path for a runtime handshake file. When given, the file is
   * written (JSON `{ url, port, pid }`, UTF-8) after the server starts
   * listening and removed again by {@link StartedServer.close}.
   */
  runtimePath?: string;
  /**
   * Optional open SQLite handle. When supplied together with {@link config},
   * the server assembles the full P2 web app via `createServerApp` instead of
   * the P0 health-only app. When either is omitted the behaviour is unchanged
   * (health endpoint only) — this keeps the Electron utilityProcess boot and
   * the packaged `main.cjs` smoke test working without a database.
   */
  db?: SqliteDatabase;
  /** Optional resolved runtime config; required alongside {@link db}. */
  config?: AppConfig;
  /** Pure API mode: no browser pages or static assets. */
  apiOnly?: boolean;
  /**
   * Whether to start the background task scheduler once the full app is
   * composed. Defaults to `true` outside the test environment and `false`
   * under Vitest (`NODE_ENV=test` / `VITEST` set), so unit tests never spawn a
   * 600 s collection loop. Pass `false` to opt out explicitly, or `true` to
   * force it on even under test.
   */
  scheduler?: boolean;
}

/** True when running under the Vitest test runner. */
function isTestEnvironment(): boolean {
  return process.env['NODE_ENV'] === 'test' || process.env['VITEST'] !== undefined;
}

/**
 * `--serve` is a production server, so it defaults to pure API mode unless the
 * operator explicitly sets `SERVERMONITOR_API_ONLY=0` (the legacy browser UI
 * remains available for local development and compatibility tests).
 */
function apiOnlyForServe(): boolean {
  const raw = (process.env['SERVERMONITOR_API_ONLY'] ?? '').trim().toLowerCase();
  return !(raw === '0' || raw === 'false' || raw === 'no' || raw === 'off');
}

export interface StartedServer {
  url: string;
  port: number;
  host: string;
  close: () => Promise<void>;
}

/** Turn a bind address into a URL-safe host (`0.0.0.0` → loopback). */
function advertisedHost(bindHost: string): string {
  if (bindHost === '0.0.0.0' || bindHost === '::' || bindHost === '') {
    return '127.0.0.1';
  }
  return bindHost.includes(':') ? `[${bindHost}]` : bindHost;
}

/**
 * Starts the HTTP server and resolves once it is listening. It binds loopback
 * unless {@link StartServerOptions.host} explicitly requests another interface.
 * The returned `close()` shuts the server down and resolves when done.
 */
export async function startServer(opts: StartServerOptions = {}): Promise<StartedServer> {
  const requestedPort = opts.port ?? 0;
  const requestedHost = opts.host ?? '127.0.0.1';

  // Full composition when a database + config are injected; otherwise the
  // P0 health-only app (default Electron boot). The composition module is
  // imported lazily so the health-only bundle never loads the native
  // better-sqlite3 / @primno/dpapi modules at startup.
  let app: Express;
  let stopScheduler: (() => void) | null = null;
  const eventBus = createEventBus();
  if (opts.db && opts.config) {
    // Fold DB-stored hosts into `config.servers` BEFORE the scheduler is built.
    // `createServerApp` performs this refresh too, but it runs *after* the
    // scheduler starts, so hosts that exist only in the database would be
    // missing from scheduled tasks (collection / inventory) for the whole run.
    try {
      const { hasStoredHosts, buildServers } = await import('./config/hosts');
      if (hasStoredHosts(opts.db)) {
        opts.config.servers = buildServers(opts.db, { baseServers: opts.config.servers });
      }
    } catch (err) {
      console.error('[server] failed to load stored hosts before scheduler:', err);
    }

    // Start the background scheduler before composing the web app so the task
    // center routes can see the live scheduler instance (late binding). The
    // wiring module is imported lazily so the health-only bundle never loads
    // the collector/storage stack. Scheduler failures must never prevent the
    // HTTP server from coming up.
    let schedulerForTasks: import('./runtime/scheduler').Scheduler | null = null;
    const shouldStartScheduler = opts.scheduler ?? !isTestEnvironment();
    if (shouldStartScheduler) {
      try {
        const { startSchedulerIfConfigured } = await import('./runtime/wiring');
        const handle = startSchedulerIfConfigured({
          db: opts.db,
          config: opts.config,
          deps: { events: eventBus },
        });
        if (handle) {
          stopScheduler = handle.stop;
          schedulerForTasks = handle.scheduler;
          const { startLiveCollector } = await import('./runtime/live-collector');
          const stopLive = startLiveCollector(opts.db, opts.config, eventBus);
          stopScheduler = () => {
            stopLive();
            handle.stop();
          };
        }
      } catch (err) {
        console.error('[server] failed to start scheduler:', err);
      }
    }

    try {
      const reloadScheduledTasks = async (_target: string): Promise<void> => {
        // A task or settings save changed cadence / parameters. Rebuild the
        // full task set from the current settings and swap it in for the next
        // tick. Single-flight slots and `task_state` history are preserved.
        try {
          const { buildScheduledTasks } = await import('./runtime/wiring');
          const next = buildScheduledTasks({ db: opts.db!, config: opts.config!, deps: { events: eventBus } });
          schedulerForTasks?.replaceTasks(next);
        } catch (err) {
          console.error('[server] failed to reload scheduled tasks after config change:', err);
        }
      };
      const { createServerApp } = await import('./web/composition');
      app = createServerApp({
        db: opts.db,
        config: opts.config,
        apiOnly: opts.apiOnly,
        deps: schedulerForTasks ? {
          tasks: {
            scheduler: schedulerForTasks,
            onConfigApplied: reloadScheduledTasks,
          },
          settings: {
            onSettingsApplied: reloadScheduledTasks,
          },
        } : undefined,
        eventBus,
      });
    } catch (err) {
      // The scheduler is already live at this point; do not leave it ticking
      // behind a failed composition.
      if (stopScheduler) {
        stopScheduler();
        stopScheduler = null;
      }
      eventBus.close();
      throw err;
    }
  } else {
    app = createApp();
  }

  const httpServer: Server = createServer(app);
  let listening = false;
  let sshSessionsDisposed = false;

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        httpServer.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = (): void => {
        httpServer.removeListener('error', onError);
        resolve();
      };
      httpServer.once('error', onError);
      httpServer.once('listening', onListening);
      httpServer.listen(requestedPort, requestedHost);
    });
    listening = true;

    const address = httpServer.address();
    if (address === null || typeof address === 'string') {
      throw new Error('startServer: failed to determine bound address');
    }

    const boundPort = (address as AddressInfo).port;
    const url = `http://${advertisedHost(requestedHost)}:${boundPort}`;
    const { runtimePath } = opts;

    // Handshake: let a parent process (Electron main) discover the bound port.
    if (runtimePath) {
      await mkdir(path.dirname(runtimePath), { recursive: true });
      const runtime = { url, port: boundPort, pid: process.pid };
      await writeFile(runtimePath, JSON.stringify(runtime), 'utf8');
    }

    return {
      url,
      port: boundPort,
      host: requestedHost,
      close: async () => {
        // Close terminal SSH sessions before draining HTTP: force-closing the
        // SSE stream alone would leave the ssh2 client alive and skip the
        // session's audit end row.
        eventBus.close();
        if (!sshSessionsDisposed) {
          sshSessionsDisposed = true;
          const sessions = app.locals?.['sshSessions'] as
            | { dispose?: () => void }
            | null
            | undefined;
          try {
            sessions?.dispose?.();
          } catch (err) {
            console.error('[server] failed to dispose SSH sessions:', err);
          }
        }
        // Stop the scheduler before draining HTTP so no in-flight tick races
        // the shutdown. `stop()` is idempotent.
        if (stopScheduler) {
          stopScheduler();
          stopScheduler = null;
        }
        if (listening) {
          listening = false;
          await new Promise<void>((resolve, reject) => {
            // SSE/terminal streams can keep a connection alive indefinitely.
            // Give them a short grace period, then force-close so systemd or
            // Docker can stop the process without waiting for the kill timeout.
            const timer = setTimeout(() => httpServer.closeAllConnections?.(), 3_000);
            timer.unref?.();
            httpServer.close((err) => {
              clearTimeout(timer);
              if (err) reject(err);
              else resolve();
            });
          });
        }
        if (runtimePath) {
          await rm(runtimePath, { force: true });
        }
      },
    };
  } catch (err) {
    // A half-started server must not keep listening after bootstrap fails.
    if (stopScheduler) {
      stopScheduler();
      stopScheduler = null;
    }
    if (listening) {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
    eventBus.close();
    throw err;
  }
}

/** Reads `--name value` or `--name=value` from the process arguments. */
function argValue(name: string): string | undefined {
  const argv = process.argv;
  const eq = `${name}=`;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === name) {
      return argv[index + 1];
    }
    if (token.startsWith(eq)) {
      return token.slice(eq.length);
    }
  }
  return undefined;
}

/**
 * Non-interactive first-run admin creation for API-only deployments.
 *
 * Usage:
 *   SERVERMONITOR_ADMIN_PASSWORD=... node dist/main.cjs --init-admin \
 *     --data-dir /var/lib/servermonitor [--username admin]
 *
 * The password is read from the environment (preferred) or `--password`.
 */
async function runInitAdminCli(): Promise<void> {
  const { resolveRuntimePaths, resolveLegacyCandidates, firstRunImport, migrateWithBackup } =
    await import('./runtime/first-run');
  const { openDatabase } = await import('./storage/db');
  const { initSchema } = await import('./storage/schema');
  const { configureSecretFallback, isDpapiPlatformSupported } = await import('./storage/dpapi');
  const { resolveSecretKey } = await import('./storage/secret-key');
  const { assertPortableSecretsDecryptable } = await import('./storage/secret-validation');

  const resolved = resolveRuntimePaths(process.argv, process.env);
  await mkdir(resolved.dataDir, { recursive: true });

  let secretKey = resolveSecretKey({
    dataDir: resolved.dataDir,
    env: process.env,
    create: false,
  }).key;
  if (secretKey !== null) {
    configureSecretFallback(secretKey);
  }

  await firstRunImport({
    dataDir: resolved.dataDir,
    dbPath: resolved.dbPath,
    legacyDbCandidates: resolved.importLegacy
      ? resolveLegacyCandidates(resolved.dataDir, process.env)
      : [],
    configSeedPath: resolved.configSeedPath,
    env: process.env,
  });

  const db = openDatabase(resolved.dbPath);
  try {
    await migrateWithBackup(resolved.dbPath, db);
    initSchema(db);
    const scan = assertPortableSecretsDecryptable(db, secretKey);
    if (secretKey === null && scan.portable === 0) {
      const explicitKey = Boolean(
        process.env['SERVERMONITOR_SECRET_KEY']?.trim()
          || process.env['SERVERMONITOR_SECRET_KEY_FILE']?.trim(),
      );
      if (!isDpapiPlatformSupported() || explicitKey) {
        const created = resolveSecretKey({
          dataDir: resolved.dataDir,
          env: process.env,
          create: true,
        });
        secretKey = created.key;
        if (secretKey !== null) {
          configureSecretFallback(secretKey);
          console.log(`[secrets] created portable secret key at ${created.path}`);
        }
      }
    }

    const username = argValue('--username') || process.env['SERVERMONITOR_ADMIN_USERNAME'] || 'admin';
    const adminPassword = argValue('--password') || process.env['SERVERMONITOR_ADMIN_PASSWORD'];
    if (!adminPassword || adminPassword.length < 8) {
      throw new Error('管理员密码至少 8 位；请设置 SERVERMONITOR_ADMIN_PASSWORD 或使用 --password');
    }
    const { setAdminPassword } = await import('./web/routes/auth');
    setAdminPassword(db, { current: null, newPassword: adminPassword, username });
    console.log(`[init-admin] created administrator ${username}`);
  } finally {
    db.close();
  }
}

/**
 * Perform the packaged-desktop startup sequence: resolve the data directory,
 * import a legacy database / config seed on first run, open the database,
 * migrate it behind a pre-migration backup, initialise the schema, assemble the
 * full web app and start listening.
 *
 * All native/storage modules are imported lazily here (never at `server.ts`
 * module load) so the health-only entry point and the bundled `main.cjs` smoke
 * test keep booting without loading `better-sqlite3`/`@primno/dpapi`. Any
 * failure — including a failed pre-migration backup — aborts startup: the
 * database handle is closed and the error is rethrown so the process exits
 * non-zero without ever serving traffic.
 */
async function runBootstrapCli(): Promise<void> {
  const { resolveRuntimePaths, resolveLegacyCandidates, firstRunImport, migrateWithBackup } =
    await import('./runtime/first-run');
  const { openDatabase } = await import('./storage/db');
  const { initSchema } = await import('./storage/schema');
  const { loadConfig } = await import('./config/config');
  const { configureSecretFallback, isDpapiPlatformSupported } = await import('./storage/dpapi');
  const { resolveSecretKey } = await import('./storage/secret-key');
  const { assertPortableSecretsDecryptable } = await import('./storage/secret-validation');
  const { loadAppSettings } = await import('./storage/settings');

  const resolved = resolveRuntimePaths(process.argv, process.env);
  await mkdir(resolved.dataDir, { recursive: true });

  // Load an existing key before touching the database. Explicit key paths must
  // already exist; never create a fresh key over an existing database.
  let secretKey = resolveSecretKey({
    dataDir: resolved.dataDir,
    env: process.env,
    create: false,
  }).key;
  if (secretKey !== null) {
    configureSecretFallback(secretKey);
    console.log('[secrets] portable secret backend loaded');
  }

  const legacyCandidates = resolved.importLegacy
    ? resolveLegacyCandidates(resolved.dataDir, process.env)
    : [];
  const importResult = await firstRunImport({
    dataDir: resolved.dataDir,
    dbPath: resolved.dbPath,
    legacyDbCandidates: legacyCandidates,
    configSeedPath: resolved.configSeedPath,
    env: process.env,
  });
  for (const message of importResult.messages) {
    console.log('[first-run] ' + message);
  }

  // The database is opened only *after* firstRunImport so the atomic legacy
  // copy can replace the file (a SQLite file cannot be renamed over while a
  // handle is open on Windows).
  const db = openDatabase(resolved.dbPath);
  let started: StartedServer;
  try {
    await migrateWithBackup(resolved.dbPath, db);
    initSchema(db);

    // Only create a key when the database has no portable payloads. A missing
    // key over existing SMENC1 secrets would silently make passwords and SSH
    // credentials undecryptable.
    const scan = assertPortableSecretsDecryptable(db, secretKey);
    if (secretKey === null && scan.portable === 0) {
      const explicitKey = Boolean(
        process.env['SERVERMONITOR_SECRET_KEY']?.trim() ||
          process.env['SERVERMONITOR_SECRET_KEY_FILE']?.trim(),
      );
      if (!isDpapiPlatformSupported() || explicitKey) {
        const created = resolveSecretKey({
          dataDir: resolved.dataDir,
          env: process.env,
          create: true,
        });
        secretKey = created.key;
        if (secretKey !== null) {
          configureSecretFallback(secretKey);
          console.log(`[secrets] created portable secret key at ${created.path}`);
        }
      }
    }

    const storedDashboard = loadAppSettings(db)['dashboard'] ?? {};
    const dashboardHost =
      typeof storedDashboard['host'] === 'string' && storedDashboard['host'].trim()
        ? storedDashboard['host']
        : undefined;
    const dashboardPort =
      typeof storedDashboard['port'] === 'number' &&
      Number.isInteger(storedDashboard['port']) &&
      storedDashboard['port'] >= 0 &&
      storedDashboard['port'] <= 65535
        ? storedDashboard['port']
        : undefined;
    const config = loadConfig(
      {
        ...process.env,
        SERVERMONITOR_DATA_DIR: resolved.dataDir,
      },
      dashboardHost !== undefined || dashboardPort !== undefined
        ? { dashboard: { host: dashboardHost, port: dashboardPort } }
        : undefined,
    );
    if (resolved.port !== undefined) {
      config.port = resolved.port;
    }

    started = await startServer({
      port: resolved.port ?? config.port,
      // Electron-hosted backends must stay on loopback even if the user's
      // environment exports SERVERMONITOR_HOST; only explicit headless mode
      // may expose another interface.
      host: resolved.serve ? (resolved.host ?? config.host) : undefined,
      runtimePath: resolved.runtimePath,
      db,
      config,
      // Headless `--serve` deployments are API-only unless explicitly opted out.
      apiOnly: resolved.serve ? apiOnlyForServe() : false,
    });
  } catch (err) {
    try {
      db.close();
    } catch {
      /* best-effort cleanup; the original error is what matters */
    }
    throw err;
  }

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await started.close();
    } finally {
      try {
        db.close();
      } catch {
        /* already closed */
      }
    }
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    shutdown()
      .then(() => process.exit(0))
      .catch((err) => {
        console.error(`[server] shutdown after ${signal} failed:`, err);
        process.exit(1);
      });
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);

  console.log('SERVER_HOST=' + started.host);
  console.log('SERVER_URL=' + started.url);
}

// CLI entry: when run directly (e.g. `node dist/main.cjs --port 0`), start the
// server and print its URL so the Electron main process can pick it up. The
// full data-directory bootstrap (open DB, first-run import, migrate, compose the
// web app) only runs when a `--data-dir`/`--import-legacy` flag is present; a
// bare `--port`/`--runtime` invocation keeps the historical health-only
// behaviour so the packaged smoke test still passes.
if (require.main === module) {
  const serveEnv = (process.env['SERVERMONITOR_SERVE'] ?? '').trim().toLowerCase();
  const desktopHosted = (process.env['SERVERMONITOR_DESKTOP'] ?? '').trim() === '1';
  const hasDataDir = process.argv.some(
    (token) =>
      token === '--data-dir' ||
      token.startsWith('--data-dir=') ||
      token === '--import-legacy',
  );
  const hasServeFlag = process.argv.some((token) => token === '--serve');
  // Electron exports its environment to the backend child. A global
  // SERVERMONITOR_SERVE must not turn the desktop's private backend into a
  // LAN listener; only an explicit data-dir launch keeps desktop bootstrap.
  const wantsBootstrap =
    hasDataDir ||
    (!desktopHosted &&
      (hasServeFlag ||
        serveEnv === '1' ||
        serveEnv === 'true' ||
        serveEnv === 'yes' ||
        serveEnv === 'on'));

  const wantsInitAdmin = process.argv.some((token) => token === '--init-admin');

  if (wantsInitAdmin) {
    runInitAdminCli().catch((err) => {
      console.error('[init-admin] failed:', err);
      process.exitCode = 1;
    });
  } else if (wantsBootstrap) {
    runBootstrapCli().catch((err) => {
      console.error('[server] startup failed:', err);
      process.exitCode = 1;
    });
  } else {
    const argv = process.argv;
    const portIdx = argv.indexOf('--port');
    const port = portIdx >= 0 ? Number(argv[portIdx + 1]) : 0;
    const runtimeIdx = argv.indexOf('--runtime');
    const runtimePath = runtimeIdx >= 0 ? argv[runtimeIdx + 1] : undefined;
    const hostIdx = argv.indexOf('--host');
    const host = hostIdx >= 0 ? argv[hostIdx + 1] : undefined;
    startServer({ port, host, runtimePath })
      .then((s) => console.log('SERVER_URL=' + s.url))
      .catch((err) => {
        console.error('[server] startup failed:', err);
        process.exitCode = 1;
      });
  }
}
