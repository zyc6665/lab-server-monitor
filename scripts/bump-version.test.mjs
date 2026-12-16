// node --test scripts/bump-version.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'bump-version.mjs');

// Build a throwaway repo root with the given package.json versions and,
// optionally, deploy files whose image tag is `deploy`.
function fixture({ root, server, desktop, deploy }) {
  const dir = mkdtempSync(join(tmpdir(), 'bump-'));
  const pkgs = {
    'package.json': root,
    'apps/server/package.json': server,
    'apps/desktop/package.json': desktop,
  };
  for (const [rel, v] of Object.entries(pkgs)) {
    if (v === undefined) continue;
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), JSON.stringify({ name: rel, version: v }, null, 2) + '\n');
  }
  if (deploy !== undefined) {
    mkdirSync(join(dir, 'deploy'), { recursive: true });
    writeFileSync(
      join(dir, 'deploy/Dockerfile'),
      `#   docker build -f deploy/Dockerfile -t lab-server-monitor:${deploy} .\n`,
    );
    writeFileSync(
      join(dir, 'deploy/docker-compose.yml'),
      `services:\n  servermonitor:\n    image: lab-server-monitor:${deploy}\n`,
    );
  }
  return dir;
}

const run = (dir, ...args) =>
  spawnSync(process.execPath, [SCRIPT, ...args], {
    env: { ...process.env, BUMP_VERSION_ROOT: dir },
    encoding: 'utf8',
  });

const ver = (dir, rel) => JSON.parse(readFileSync(join(dir, rel), 'utf8')).version;
const deployTag = (dir, rel) => {
  const m = readFileSync(join(dir, rel), 'utf8').match(/lab-server-monitor:(\S+)/);
  return m ? m[1] : null;
};

test('--check passes when root tracks desktop and deploy tracks server', () => {
  const dir = fixture({ root: '0.22.0', server: '0.13.0', desktop: '0.22.0', deploy: '0.13.0' });
  const r = run(dir, '--check');
  assert.equal(r.status, 0);
  assert.match(r.stdout, /desktop=0\.22\.0 server=0\.13\.0/);
});

test('--check fails when root disagrees with desktop', () => {
  const dir = fixture({ root: '0.21.4', server: '0.21.4', desktop: '0.22.0', deploy: '0.21.4' });
  const r = run(dir, '--check');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /root .* must track desktop/);
});

test('--check fails when deploy image tag does not match server', () => {
  const dir = fixture({ root: '0.22.0', server: '0.13.0', desktop: '0.22.0', deploy: '0.12.0' });
  const r = run(dir, '--check');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /image tag 0\.12\.0 must match server version 0\.13\.0/);
});

test('--check reports malformed version', () => {
  const dir = fixture({ root: '0.22.0', server: 'nope', desktop: '0.22.0' });
  const r = run(dir, '--check');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /malformed version/);
});

test('bump desktop updates root + desktop only, leaving server and deploy untouched', () => {
  const dir = fixture({ root: '0.21.4', server: '0.21.4', desktop: '0.21.4', deploy: '0.21.4' });
  assert.equal(run(dir, 'desktop', '0.22.0').status, 0);
  assert.equal(ver(dir, 'package.json'), '0.22.0');
  assert.equal(ver(dir, 'apps/desktop/package.json'), '0.22.0');
  assert.equal(ver(dir, 'apps/server/package.json'), '0.21.4', 'server must not move');
  assert.equal(deployTag(dir, 'deploy/docker-compose.yml'), '0.21.4', 'deploy must not move');
});

test('bump server updates server + deploy refs only, leaving root and desktop untouched', () => {
  const dir = fixture({ root: '0.22.0', server: '0.22.0', desktop: '0.22.0', deploy: '0.22.0' });
  assert.equal(run(dir, 'server', '0.13.0').status, 0);
  assert.equal(ver(dir, 'apps/server/package.json'), '0.13.0');
  assert.equal(deployTag(dir, 'deploy/docker-compose.yml'), '0.13.0');
  assert.equal(deployTag(dir, 'deploy/Dockerfile'), '0.13.0');
  assert.equal(ver(dir, 'package.json'), '0.22.0', 'root must not move');
  assert.equal(ver(dir, 'apps/desktop/package.json'), '0.22.0', 'desktop must not move');
  assert.equal(run(dir, '--check').status, 0);
});

test('legacy single-arg bump updates all targets and deploy', () => {
  const dir = fixture({ root: '0.1.0', server: '0.1.0', desktop: '0.1.0', deploy: '0.1.0' });
  assert.equal(run(dir, '0.2.0-rc.1').status, 0);
  assert.equal(ver(dir, 'package.json'), '0.2.0-rc.1');
  assert.equal(ver(dir, 'apps/server/package.json'), '0.2.0-rc.1');
  assert.equal(ver(dir, 'apps/desktop/package.json'), '0.2.0-rc.1');
  assert.equal(deployTag(dir, 'deploy/docker-compose.yml'), '0.2.0-rc.1');
  assert.equal(run(dir, '--check').status, 0);
});

test('bump server works when deploy files are absent', () => {
  const dir = fixture({ root: '0.1.0', server: '0.1.0', desktop: '0.1.0' });
  assert.equal(run(dir, 'server', '0.2.0').status, 0);
  assert.equal(ver(dir, 'apps/server/package.json'), '0.2.0');
  assert.equal(run(dir, '--check').status, 0);
});

test('rejects invalid version', () => {
  const dir = fixture({ root: '0.1.0', server: '0.1.0', desktop: '0.1.0' });
  assert.equal(run(dir, 'desktop', 'v1').status, 1);
});

test('rejects unknown target', () => {
  const dir = fixture({ root: '0.1.0', server: '0.1.0', desktop: '0.1.0' });
  assert.equal(run(dir, 'backend', '1.0.0').status, 1);
});
