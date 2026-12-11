#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { resolveDataDir, restoreBackup } from './backup-lib.mjs';

const { values } = parseArgs({
  options: {
    backup: { type: 'string' },
    'data-dir': { type: 'string' },
    db: { type: 'string' },
    force: { type: 'boolean', default: false },
  },
});

if (!values.backup) {
  console.error('[restore] --backup <dir> is required');
  process.exitCode = 1;
} else {
  try {
    const result = restoreBackup({
      backupDir: values.backup,
      dataDir: resolveDataDir(values['data-dir']),
      dbPath: values.db,
      force: values.force,
    });
    console.log(`[restore] restored ${result.restoredFrom}`);
    if (result.safetyDir) console.log(`[restore] previous database saved to ${result.safetyDir}`);
    console.log('[restore] start the server and verify /readyz');
  } catch (error) {
    console.error(`[restore] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
