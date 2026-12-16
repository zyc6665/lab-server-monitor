import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { liveCommand } from '../../src/runtime/live-probe';

// Extracts the embedded Python body from the heredoc produced by liveCommand().
function extractPython(): string {
  const cmd = liveCommand(1);
  const marker = 'SERVERMONITOR_LIVE';
  const afterRedirect = cmd.indexOf(marker) + marker.length;
  const start = cmd.indexOf('\n', afterRedirect) + 1;
  const end = cmd.lastIndexOf('\n' + marker);
  if (start <= 0 || end < 0) throw new Error('heredoc markers not found');
  return cmd.slice(start, end);
}

// Only the imports + function definitions, before the infinite main loop starts.
function definitionsOnly(py: string): string {
  const cut = py.indexOf("\nsmi = shutil.which('nvidia-smi')");
  if (cut < 0) throw new Error('main-loop start not found');
  return py.slice(0, cut);
}

function detectPython(): string | undefined {
  const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  for (const cmd of candidates) {
    const r = spawnSync(cmd, ['-I', '-c', 'import sys;print(sys.version_info[0])'], { encoding: 'utf8' });
    if (!r.error && r.status === 0 && r.stdout.trim() === '3') return cmd;
  }
  return undefined;
}

const PY = detectPython();

const HARNESS = `
import sys, types, json, base64

# Provide unix-only modules so the embedded import line works on Windows too.
def _raise_key(uid):
    raise KeyError(uid)
_pwd = types.ModuleType('pwd')
_pwd.getpwuid = _raise_key
sys.modules.setdefault('pwd', _pwd)
_res = types.ModuleType('resource')
_res.RUSAGE_SELF = 0
_res.getrusage = lambda who: types.SimpleNamespace(ru_utime=0.0, ru_stime=0.0, ru_maxrss=0)
sys.modules.setdefault('resource', _res)

ns = {}
exec(base64.b64decode("__DEFS_B64__").decode('utf8'), ns)


class FakeFile:
    def __init__(self, data, binary):
        self.data = data.encode() if isinstance(data, str) else data
        self.binary = binary
        self._lines = self.data.splitlines(keepends=True)
        self._i = 0
    def __enter__(self):
        return self
    def __exit__(self, *a):
        return False
    def read(self):
        return self.data if self.binary else self.data.decode('utf8', 'replace')
    def readline(self):
        if self._i < len(self._lines):
            line = self._lines[self._i]
            self._i += 1
            return line if self.binary else line.decode('utf8', 'replace')
        return b'' if self.binary else ''
    def __iter__(self):
        for line in self._lines:
            yield line if self.binary else line.decode('utf8', 'replace')
    def close(self):
        pass


class FakeFS:
    def __init__(self):
        self.map = {}
        self.seq = {}
    def set(self, path, value):
        self.map[path] = value
    def open(self, path, mode='r', *a, **k):
        if path not in self.map:
            raise FileNotFoundError(2, 'No such file', path)
        val = self.map[path]
        if isinstance(val, list):
            i = self.seq.get(path, 0)
            self.seq[path] = i + 1
            val = val[min(i, len(val) - 1)]
        if isinstance(val, type) and issubclass(val, BaseException):
            raise val()
        if isinstance(val, BaseException):
            raise val
        return FakeFile(val, 'b' in mode)


class FakeOs:
    def __init__(self, uids):
        self.uids = uids
    def stat(self, path):
        pid = int(str(path).rsplit('/', 1)[1])
        return types.SimpleNamespace(st_uid=self.uids.get(pid, 0))
    def sysconf(self, name):
        return 100


class FakePwd:
    def __init__(self, users):
        self.users = users
    def getpwuid(self, uid):
        if uid in self.users:
            return types.SimpleNamespace(pw_name=self.users[uid])
        raise KeyError(uid)


class FakeSub:
    DEVNULL = -3
    SubprocessError = RuntimeError
    def __init__(self):
        self.handlers = []
    def on(self, needle, result):
        self.handlers.append((needle, result))
    def check_output(self, args, **kw):
        joined = ' '.join(args) if isinstance(args, (list, tuple)) else str(args)
        for needle, result in self.handlers:
            if needle in joined:
                if callable(result):
                    result = result(args)
                if isinstance(result, BaseException):
                    raise result
                return result.encode() if isinstance(result, str) else result
        raise FileNotFoundError('unexpected command: ' + joined)


def stat_line(pid, start):
    toks = ['S'] + ['0'] * 18 + [str(start)] + ['0'] * 5
    return str(pid) + ' (proc) ' + ' '.join(toks) + '\\n'


R = {}
fs = FakeFS()


def install(docker='/usr/bin/docker', uids=None, users=None, sub=None):
    fs.map.clear()
    fs.seq.clear()
    ns['open'] = fs.open
    ns['os'] = FakeOs(uids or {})
    ns['pwd'] = FakePwd(users or {})
    ns['shutil'] = types.SimpleNamespace(which=lambda n: ('/usr/bin/' + n) if n in ('nvidia-smi', 'docker') else None)
    ns['smi'] = '/usr/bin/nvidia-smi'
    ns['docker'] = docker
    ns['INSTANCE'] = 'inst-1'
    ns['BOOT_ID'] = 'boot-1'
    ns['container_snapshot'] = dict(instance='inst-1', sampled_at=0, quality='unsupported', containers=[])
    ns['container_version'] = 0
    ns['PROC_CACHE'] = {}
    ns['subprocess'] = sub or FakeSub()
    return ns['subprocess']


# --- container_identity: cgroup v1 / v2 systemd / unsupported / host / denied ---
install()
fs.set('/proc/9/cgroup', '12:devices:/docker/' + 'a' * 64 + '\\n')
R['cgroup_v1'] = list(ns['container_identity'](9))

install()
fs.set('/proc/9/cgroup', '0::/system.slice/docker-' + 'b' * 64 + '.scope\\n')
R['cgroup_v2'] = list(ns['container_identity'](9))

install()
fs.set('/proc/9/cgroup', '12:devices:/kubepods/besteffort/pod123/abcd\\n')
R['unsupported'] = list(ns['container_identity'](9))

install()
fs.set('/proc/9/cgroup', '0::/user.slice/user-1000.slice/user@1000.service/app-3.scope\\n')
R['host'] = list(ns['container_identity'](9))

install()
fs.set('/proc/9/cgroup', PermissionError(13, 'Permission denied'))
R['missing_permission'] = list(ns['container_identity'](9))

# --- refresh_containers: only full 64-hex IDs kept, docker absence, docker error ---
s = FakeSub()
s.on(' ps ', 'c' * 64 + '\\tmycontainer\\n' + 'deadbeef\\ttoo-short\\n')
install(sub=s)
ns['refresh_containers']()
snap = ns['container_snapshot']
R['refresh_ok'] = dict(quality=snap['quality'], count=len(snap['containers']),
                       first=snap['containers'][0]['id'], name=snap['containers'][0]['name'],
                       version=ns['container_version'])

install(docker=None)
ns['container_snapshot'] = dict(instance='inst-1', sampled_at=5, quality='ok', containers=[dict(id='x', name='y')])
ns['refresh_containers']()
snap = ns['container_snapshot']
R['refresh_unsupported'] = dict(quality=snap['quality'], count=len(snap['containers']))

s = FakeSub()
s.on(' ps ', OSError(1, 'docker gone'))
install(sub=s)
ns['container_snapshot'] = dict(instance='inst-1', sampled_at=7, quality='ok', containers=[dict(id='z' * 64, name='keep')])
ns['refresh_containers']()
snap = ns['container_snapshot']
R['refresh_error'] = dict(quality=snap['quality'], count=len(snap['containers']), sampled_at=snap['sampled_at'])

# --- active_jobs: full container ID exposed, pwd fallback, PID reuse skipped ---
cid = 'e' * 64
s = FakeSub()
s.on('--query-compute-apps', 'GPU-abc, 123, 1024\\n')
install(uids={123: 1000}, users={1000: 'alice'}, sub=s)
fs.set('/proc/uptime', '1000.00 0.00\\n')
fs.set('/proc/123/stat', [stat_line(123, 500), stat_line(123, 500)])
fs.set('/proc/123/comm', 'python3\\n')
fs.set('/proc/123/cgroup', '0::/docker/' + cid + '\\n')
ns['container_snapshot'] = dict(instance='inst-1', sampled_at=0, quality='ok',
                                containers=[dict(id=cid, name='trainer')])
R['jobs_normal'] = ns['active_jobs']()

s = FakeSub()
s.on('--query-compute-apps', 'GPU-abc, 123, 1024\\n')
install(uids={123: 1000}, users={}, sub=s)
fs.set('/proc/uptime', '1000.00 0.00\\n')
fs.set('/proc/123/stat', [stat_line(123, 500), stat_line(123, 500)])
fs.set('/proc/123/comm', 'python3\\n')
fs.set('/proc/123/cgroup', '0::/host\\n')
R['jobs_unknown_user'] = ns['active_jobs']()

s = FakeSub()
s.on('--query-compute-apps', 'GPU-abc, 123, 1024\\n')
install(uids={123: 0}, users={0: 'root'}, sub=s)
fs.set('/proc/uptime', '1000.00 0.00\\n')
fs.set('/proc/123/stat', [stat_line(123, 500), stat_line(123, 900)])
fs.set('/proc/123/comm', 'python3\\n')
fs.set('/proc/123/cgroup', '0::/docker/' + 'd' * 64 + '\\n')
R['pid_reuse'] = ns['active_jobs']()

# --- cpu / memory / machine-id / boot-id helpers ---
install()
fs.set('/proc/stat', 'cpu  100 0 100 800 100 0 0 0 0 0\\n')
R['cpu'] = list(ns['cpu_ticks']())
fs.set('/proc/meminfo', 'MemTotal: 1000 kB\\nMemAvailable: 500 kB\\n')
R['memory'] = ns['memory']()
fs.set('/etc/machine-id', 'abc123\\n')
R['machine_id'] = ns['machine_instance']()
fs.set('/proc/sys/kernel/random/boot_id', 'boot-xyz\\n')
R['boot_id'] = ns['boot_id']()

print(json.dumps(R))
`;

function buildScript(): string {
  const b64 = Buffer.from(definitionsOnly(extractPython()), 'utf8').toString('base64');
  return HARNESS.replace('__DEFS_B64__', b64);
}

describe('embedded live-probe python', () => {
  it.skipIf(!PY)('detects docker cgroups, container list and job sampling from mocked /proc', () => {
    const r = spawnSync(PY as string, ['-I', '-u', '-B', '-'], {
      input: buildScript(),
      encoding: 'utf8',
      timeout: 30000,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error(`python exited ${r.status}: ${r.stderr || r.stdout}`);

    const lines = (r.stdout || '').trim().split(/\r?\n/);
    const out = JSON.parse(lines[lines.length - 1]);

    // container_identity variants
    expect(out.cgroup_v1).toEqual(['a'.repeat(64), 'docker']);
    expect(out.cgroup_v2).toEqual(['b'.repeat(64), 'docker']);
    expect(out.unsupported).toEqual([null, 'unsupported']);
    expect(out.host).toEqual([null, 'host']);
    expect(out.missing_permission).toEqual([null, 'unresolved']);

    // refresh_containers: full ID kept, short ID dropped; docker absent / error handling
    expect(out.refresh_ok.quality).toBe('ok');
    expect(out.refresh_ok.count).toBe(1);
    expect(out.refresh_ok.first).toBe('c'.repeat(64));
    expect(out.refresh_ok.name).toBe('mycontainer');
    expect(out.refresh_ok.version).toBeGreaterThan(0);
    expect(out.refresh_unsupported).toEqual({ quality: 'unsupported', count: 0 });
    expect(out.refresh_error).toEqual({ quality: 'error', count: 1, sampled_at: 7 });

    // active_jobs normal: full container ID, user, runtime, docker state
    expect(out.jobs_normal).toHaveLength(1);
    const job = out.jobs_normal[0];
    expect(job.uuid).toBe('GPU-abc');
    expect(job.pid).toBe(123);
    expect(job.user).toBe('alice');
    expect(job.used_mb).toBe(1024);
    expect(job.container_id).toBe('e'.repeat(64));
    expect(job.container_id).toHaveLength(64);
    expect(job.container_name).toBe('trainer');
    expect(job.container_state).toBe('docker');
    expect(job.process_name).toBe('python3');
    expect(job.runtime_s).toBe(995);
    expect(job.start_ticks).toBe(500);

    // pwd lookup miss keeps the process with uid fallback
    expect(out.jobs_unknown_user).toHaveLength(1);
    expect(out.jobs_unknown_user[0].user).toBe('uid:1000');
    expect(out.jobs_unknown_user[0].container_state).toBe('host');

    // PID recycled mid-lookup -> job dropped
    expect(out.pid_reuse).toEqual([]);

    // proc helpers
    expect(out.cpu).toEqual([1100, 900]);
    expect(out.memory).toBe(50);
    expect(out.machine_id).toBe(createHash('sha256').update('abc123').digest('hex'));
    expect(out.boot_id).toBe('boot-xyz');
  });
});
