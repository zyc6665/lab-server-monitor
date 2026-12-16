import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { liveCommand } from '../../src/runtime/live-probe';

/** Extract the embedded Python program from the heredoc wrapper. */
function embeddedPython(): string {
  const command = liveCommand(1);
  const marker = "<<'SERVERMONITOR_LIVE'\n";
  const start = command.indexOf(marker);
  expect(start).toBeGreaterThanOrEqual(0);
  const bodyStart = start + marker.length;
  const bodyEnd = command.indexOf('\nSERVERMONITOR_LIVE', bodyStart);
  expect(bodyEnd).toBeGreaterThan(bodyStart);
  return command.slice(bodyStart, bodyEnd);
}

function findPython(): string | null {
  for (const candidate of ['python3', 'python']) {
    const result = spawnSync(candidate, ['--version'], { encoding: 'utf8' });
    if (result.status === 0) return candidate;
  }
  return null;
}

describe('live probe command', () => {
  it('embeds the container/process collection structure', () => {
    const python = embeddedPython();
    expect(python).toContain('def active_jobs()');
    expect(python).toContain('def collect_containers()');
    expect(python).toContain("container_state=state");
    expect(python).toContain('machine_instance()');
    // Docker inspection must run regardless of nvidia-smi presence.
    expect(python).toContain('threading.Thread(target=collect_containers, daemon=True).start()');
    expect(python).toContain('if smi:\n    threading.Thread(target=collect_jobs, daemon=True).start()');
    // Container catalog is only attached when its version changed.
    expect(python).toContain('if container_version != sent_container_version:');
  });

  it('is valid Python (compiles) when an interpreter is available', () => {
    const python = findPython();
    if (!python) return; // environment without Python: structural checks above still run
    const source = embeddedPython();
    const result = spawnSync(
      python,
      ['-I', '-c', 'import sys; compile(sys.stdin.read(), "<probe>", "exec")'],
      { input: source, encoding: 'utf8' },
    );
    expect(result.stderr ?? '').toBe('');
    expect(result.status).toBe(0);
  });
});
