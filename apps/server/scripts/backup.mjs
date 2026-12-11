#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { createBackup, resolveDataDir } from './backup-lib.mjs';

const { values } = parseArgs({
  options: {
    'data-dir': { type: 'string' },
    db: { type: 'string' },
    out: { type: 'string' },
    keep: { type: 'string' },
  },
});

try {
  const dataDir = resolveDataDir(values['data-dir']);
  const result = await createBackup({
    dataDir,
    dbPath: values.db,
    outDir: values.out,
    keep: values.keep === undefined ? 7 : Number(values.keep),
  });
  console.log(`[backup] created ${result.dir}`);
  console.log(`[backup] schema v${result.manifest.schemaVersion}, ${result.manifest.size} bytes, sha256 ${result.manifest.sha256}`);
  if (result.pruned.length > 0) console.log(`[backup] pruned: ${result.pruned.join(', ')}`);
} catch (error) {
  console.error(`[backup] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
