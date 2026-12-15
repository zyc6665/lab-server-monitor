// Bundles the Electron main process (src/main/main.ts) into dist/main.cjs so
// the new single-stack entry can be launched without touching the legacy
// electron/main.js entrypoint. Run via `pnpm build:main`.
import { build } from 'esbuild';
import { copyFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

await build({
  absWorkingDir: desktopDir,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  bundle: true,
  external: ['electron'],
  entryPoints: ['src/main/main.ts'],
  outfile: 'dist/main.cjs',
  sourcemap: false,
});

// Renderer preload: exposes window.desktopBridge (update:* IPC) to the web UI.
await build({
  absWorkingDir: desktopDir,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  bundle: true,
  external: ['electron'],
  entryPoints: ['src/main/preload.ts'],
  outfile: 'dist/preload.cjs',
  sourcemap: false,
});

// Native renderer: React bundle plus its HTML shell and stylesheet. Everything
// is local (file://) so the renderer needs no network access of its own; server
// data arrives over IPC.
await build({
  absWorkingDir: desktopDir,
  platform: 'browser',
  format: 'iife',
  target: 'chrome122',
  bundle: true,
  jsx: 'automatic',
  entryPoints: ['src/renderer/main.tsx'],
  outfile: 'dist/renderer/renderer.js',
  define: { 'process.env.NODE_ENV': '"production"' },
  sourcemap: false,
});

mkdirSync(path.join(desktopDir, 'dist/renderer'), { recursive: true });
copyFileSync(path.join(desktopDir, 'src/renderer/liaolab.png'), path.join(desktopDir, 'dist/renderer/liaolab.png'));
copyFileSync(
  path.join(desktopDir, 'src/renderer/index.html'),
  path.join(desktopDir, 'dist/renderer/index.html'),
);
copyFileSync(
  path.join(desktopDir, 'src/renderer/styles.css'),
  path.join(desktopDir, 'dist/renderer/styles.css'),
);

// First-run / switch-server dialog. Kept as a separate local file (rather than
// a data: URL) so the preload bridge and CSP behave like a normal page.
mkdirSync(path.join(desktopDir, 'dist'), { recursive: true });
copyFileSync(
  path.join(desktopDir, 'src/main/connect.html'),
  path.join(desktopDir, 'dist/connect.html'),
);
