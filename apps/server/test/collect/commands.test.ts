import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';
import { golden } from '../golden/golden';

import { STAGES, buildCommandMap } from '../../src/collect/commands';
import { parsePidContainerMap } from '../../src/collect/parsers-text';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..', '..', '..');

/**
 * The 21 command strings, transcribed from `servermanage/commands.py`.
 * Kept inline so the assertions still ran even where no Python exists; the
 * oracle test below re-derives the same map from the Python source itself.
 */
const EXPECTED: Record<string, string> = {
  hostname: "hostname",
  os_release: "awk -F= '/^PRETTY_NAME=/{gsub(/\"/,\"\",$2); print $2}' /etc/os-release",
  kernel: "uname -r",
  uptime: "uptime",
  cpu_cores: "nproc",
  cpu_usage: "sh -c 'read _ u1 n1 s1 i1 io1 ir1 si1 st1 _ < /proc/stat; sleep 1; read _ u2 n2 s2 i2 io2 ir2 si2 st2 _ < /proc/stat; idle=$((i2+io2-i1-io1)); total=$((u2+n2+s2+i2+io2+ir2+si2+st2-u1-n1-s1-i1-io1-ir1-si1-st1)); if [ \"$total\" -le 0 ]; then printf \"0.0\\n\"; else awk -v idle=\"$idle\" -v total=\"$total\" \"BEGIN { printf \\\"%.1f\\\\n\\\", (1 - idle / total) * 100 }\"; fi'",
  memory: "free -m",
  disk: "df -hP",
  net: "awk -F'[: ]+' 'NR>2 && $2 != \"lo\" {rx += $3; tx += $11} END {printf \"%.0f %.0f\\n\", rx, tx}' /proc/net/dev",
  thermal: "for f in /sys/class/thermal/thermal_zone*/temp; do [ -r \"$f\" ] && printf '%s\t%s\n' \"$(cat \"$(dirname \"$f\")/type\" 2>/dev/null)\" \"$(cat \"$f\")\"; done 2>/dev/null",
  who: "who",
  total_processes: "ps -e --no-headers | wc -l",
  process_counts: "ps -eo user= | sort | uniq -c | sort -nr",
  top_cpu: "ps -eo user=,pid=,%cpu=,%mem=,etime=,args= --sort=-%cpu | head -n 10",
  top_memory: "ps -eo user=,pid=,%cpu=,%mem=,etime=,args= --sort=-%mem | head -n 10",
  pid_user_map: "ps -eo pid=,user=,args=",
  docker_containers: "docker ps --no-trunc --format '{{.ID}}\t{{.Names}}'",
  docker_status: "docker ps --no-trunc --format '{{.Names}}\t{{.Image}}\t{{.State}}\t{{.Status}}'",
  pid_container_map: `printf '%s\\n' /proc/[0-9]*/cgroup | awk -F/ '{file=$0; while ((getline line < file) > 0) {if (line ~ /\\/docker\\/[0-9a-f]+|docker-[0-9a-f]+\\.scope/) {print $3 "\\t" line; break}} close(file)}'`,
  gpu_summary: "nvidia-smi --query-gpu=index,name,utilization.gpu,temperature.gpu,memory.used,memory.total,uuid --format=csv,noheader,nounits",
  gpu_processes: "nvidia-smi --query-compute-apps=gpu_uuid,pid,used_memory,process_name --format=csv,noheader,nounits",
};

const GOLDEN_FILE = path.join(repoRoot, 'apps', 'server', 'test', 'collect', 'golden', 'commands.json');

describe('collect/commands', () => {
  it('exposes exactly the 21 recognised stages', () => {
    expect(Object.keys(STAGES)).toHaveLength(21);
    // keys and values coincide: STAGES is a self-describing enum.
    expect(Object.entries(STAGES).every(([key, value]) => key === value)).toBe(true);
    expect(Object.keys(buildCommandMap())).toHaveLength(21);
    expect(Object.keys(buildCommandMap()).sort()).toEqual([...Object.values(STAGES)].sort());
  });

  it('matches the expected 21 commands including the bulk cgroup reader', () => {
    expect(buildCommandMap()).toEqual(EXPECTED);
  });

  it.skipIf(spawnSync('sh', ['-c', 'command -v awk']).status !== 0)(
    'reads both Docker cgroup formats in a single awk pass and tolerates exited PIDs', () => {
      const dir = mkdtempSync(path.join(tmpdir(), 'gpu-cgroups-'));
      try {
        for (const pid of ['42', '43', '44']) mkdirSync(path.join(dir, 'proc', pid), { recursive: true });
        writeFileSync(path.join(dir, 'proc', '42', 'cgroup'), '0::/user.slice\n12:devices:/docker/abcdef012345\n');
        writeFileSync(path.join(dir, 'proc', '44', 'cgroup'), '0::/system.slice/docker-012345abcdef.scope\n');
        const command = buildCommandMap().pid_container_map.replace('/proc/[0-9]*/cgroup', './proc/42/cgroup ./proc/43/cgroup ./proc/44/cgroup');
        const output = execFileSync('sh', ['-c', command], { cwd: dir, encoding: 'utf8' });
        expect(parsePidContainerMap(output)).toEqual(new Map([[42, 'abcdef012345'], [44, '012345abcdef']]));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  const oracle = it;
  oracle('matches the frozen collection command golden', () => {
    const fromPython = golden<Record<string, string>>(GOLDEN_FILE, 'build_command_map');
    expect(fromPython).toEqual(EXPECTED);
    expect(buildCommandMap()).toEqual(fromPython);
  });
});
