#!/usr/bin/env node
// Version management for the monorepo.
//
// The server and the desktop client are released **independently**:
//
//   apps/desktop/package.json  -> client version
//                                  drives the `v*` release tag, the NSIS installer
//                                  name and electron-updater (latest.yml).
//   apps/server/package.json   -> server version
//                                  injected into the bundle (__APP_VERSION__) and
//                                  reported by /api/version and /api/system/health;
//                                  drives the Docker image tag.
//   package.json (root)        -> product umbrella version; tracks the client.
//   deploy/Dockerfile + deploy/docker-compose.yml image tag -> track the SERVER
//                                  version and are rewritten automatically.
//
// Usage:
//   node scripts/bump-version.mjs desktop <x.y.z>   # client release: root + desktop
//   node scripts/bump-version.mjs server  <x.y.z>   # server release: server + deploy refs
//   node scripts/bump-version.mjs <x.y.z>           # legacy: bump every target
//   node scripts/bump-version.mjs --check           # validate versions + invariants
//
// Bumping the desktop version never touches the server version (and vice versa),
// so a client-only release no longer implies a server redeploy.
//
// apps/server/src/version.ts reads apps/server/package.json (or the esbuild-injected
// __APP_VERSION__), so it needs no literal rewrite.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = process.env.BUMP_VERSION_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..');
export const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

// package.json targets and the files that back them.
export const TARGETS = {
  root: 'package.json',
  server: 'apps/server/package.json',
  desktop: 'apps/desktop/package.json',
};

// Which package.json files each CLI target writes.
const TARGET_FILES = {
  desktop: ['root', 'desktop'], // client release also advances the umbrella version
  server: ['server'],
  all: ['root', 'server', 'desktop'],
};

// Files whose content embeds the SERVER image tag (must follow the server version).
const DEPLOY_FILES = ['deploy/Dockerfile', 'deploy/docker-compose.yml'];
const DEPLOY_TAG_RE = /(lab-server-monitor:)(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/g;

function readPkg(rel) {
  return JSON.parse(readFileSync(join(ROOT, rel), 'utf8'));
}

function writePkg(rel, pkg) {
  writeFileSync(join(ROOT, rel), JSON.stringify(pkg, null, 2) + '\n', 'utf8');
}

// Read one target's version, or null when the file is absent (unit-test fixtures).
export function readVersion(target) {
  const rel = TARGETS[target];
  if (!rel || !existsSync(join(ROOT, rel))) return null;
  return String(readPkg(rel).version ?? '');
}

export function readVersions() {
  return Object.fromEntries(Object.keys(TARGETS).map((t) => [t, readVersion(t)]));
}

// Rewrite the docker image tag in the deploy files to follow the server version.
function syncDeploy(version) {
  for (const rel of DEPLOY_FILES) {
    const p = join(ROOT, rel);
    if (!existsSync(p)) continue;
    const before = readFileSync(p, 'utf8');
    const after = before.replace(DEPLOY_TAG_RE, `$1${version}`);
    if (after !== before) writeFileSync(p, after, 'utf8');
  }
}

export function check() {
  const problems = [];
  const versions = readVersions();

  for (const [t, v] of Object.entries(versions)) {
    if (v === null) {
      problems.push(`${TARGETS[t]}: missing`);
      continue;
    }
    if (!VERSION_RE.test(v)) problems.push(`${TARGETS[t]}: malformed version ${JSON.stringify(v)}`);
  }

  // Invariant 1: the umbrella root version tracks the client (desktop) version.
  if (versions.root && versions.desktop && versions.root !== versions.desktop) {
    problems.push(`root (${versions.root}) must track desktop (${versions.desktop})`);
  }

  // Invariant 2: the deploy image tag tracks the server version.
  if (versions.server && VERSION_RE.test(versions.server)) {
    for (const rel of DEPLOY_FILES) {
      const p = join(ROOT, rel);
      if (!existsSync(p)) continue;
      const text = readFileSync(p, 'utf8');
      for (const m of text.matchAll(DEPLOY_TAG_RE)) {
        if (m[2] !== versions.server) {
          problems.push(`${rel}: image tag ${m[2]} must match server version ${versions.server}`);
        }
      }
    }
  }

  return problems;
}

export function bump(target, version) {
  if (!VERSION_RE.test(version)) throw new Error(`invalid version: ${version}`);
  const files = TARGET_FILES[target];
  if (!files) throw new Error(`unknown target: ${target}`);

  for (const t of files) {
    const rel = TARGETS[t];
    const pkg = readPkg(rel);
    pkg.version = version;
    writePkg(rel, pkg);
  }

  // A server bump (or the legacy full bump) keeps the deploy image tag in sync.
  // A client-only bump leaves the deploy files untouched.
  if (files.includes('server')) syncDeploy(version);
}

function main(argv) {
  if (argv.includes('--check')) {
    const problems = check();
    if (problems.length) {
      for (const p of problems) console.error(`ERROR: ${p}`);
      return 1;
    }
    const v = readVersions();
    console.log(`versions consistent: desktop=${v.desktop} server=${v.server} root=${v.root}`);
    return 0;
  }

  const args = argv.filter((a) => a !== '--check');

  // Legacy single-argument form: bump every target.
  if (args.length === 1) {
    try {
      bump('all', args[0]);
    } catch (err) {
      console.error(String(err.message || err));
      return 1;
    }
    console.log(`version updated to ${args[0]} (all targets)`);
    return 0;
  }

  // Targeted form: <server|desktop> <version>.
  if (args.length === 2) {
    const [target, version] = args;
    try {
      bump(target, version);
    } catch (err) {
      console.error(String(err.message || err));
      return 1;
    }
    console.log(`${target} version updated to ${version}`);
    return 0;
  }

  console.error('usage: node scripts/bump-version.mjs <version> | <server|desktop> <version> | --check');
  return 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main(process.argv.slice(2));
}
