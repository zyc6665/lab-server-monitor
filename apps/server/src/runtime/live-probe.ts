export function liveCommand(interval: 1 | 5): string {
  return String.raw`exec python3 -I -u -B - ${interval === 5 ? 5 : 1} <<'SERVERMONITOR_LIVE'
import csv, ctypes as ct, hashlib, json, os, pwd, queue, re, resource, shutil, subprocess, sys, threading, time

def cpu_ticks():
    with open('/proc/stat') as stats:
        fields = list(map(int, stats.readline().split()[1:9]))
    return sum(fields), fields[3] + fields[4]

def memory():
    with open('/proc/meminfo') as info:
        fields = {line.split(':')[0]: int(line.split()[1]) for line in info}
    return round(100 * (1 - fields['MemAvailable'] / fields['MemTotal']), 2)

def number(text):
    try:
        return int(text)
    except ValueError:
        return None

def query(kind, columns):
    output = subprocess.check_output([smi, '--query-' + kind + '=' + columns,
        '--format=csv,noheader,nounits'], stderr=subprocess.DEVNULL, timeout=3)
    return list(csv.reader(output.decode('utf8', 'replace').splitlines(), skipinitialspace=True))

def machine_instance():
    for path in ('/etc/machine-id', '/var/lib/dbus/machine-id'):
        try:
            with open(path) as handle:
                value = handle.read().strip()
            if value:
                return hashlib.sha256(value.encode('utf8')).hexdigest()
        except OSError:
            pass
    return ''

def boot_id():
    try:
        with open('/proc/sys/kernel/random/boot_id') as handle:
            return handle.read().strip()
    except OSError:
        return ''

CONTAINER_HINTS = ('docker', 'containerd', 'kubepods', 'libpod', 'lxc', 'crio', 'podman')
DOCKER_CGROUP_RE = re.compile(r'/docker/([0-9a-f]{64})|docker-([0-9a-f]{64})\.scope')
PROC_CACHE = {}
PROC_CACHE_TTL = 30

def process_name(pid):
    try:
        with open('/proc/%d/comm' % pid, 'rb') as handle:
            return handle.read().decode('utf8', 'replace').strip()[:64]
    except OSError:
        return ''

def container_identity(pid):
    try:
        with open('/proc/%d/cgroup' % pid, errors='replace') as handle:
            text = handle.read()
    except OSError:
        return (None, 'unresolved')
    match = DOCKER_CGROUP_RE.search(text)
    if match:
        return ((match.group(1) or match.group(2)).lower(), 'docker')
    lowered = text.lower()
    if any(hint in lowered for hint in CONTAINER_HINTS):
        # A container runtime we do not resolve (containerd/podman/lxc/...).
        return (None, 'unsupported')
    return (None, 'host')

def process_facts(pid, start):
    key = (pid, start)
    now = time.monotonic()
    cached = PROC_CACHE.get(key)
    if cached and now - cached[0] < PROC_CACHE_TTL:
        return (cached[1], cached[2], cached[3])
    name = process_name(pid)
    cid, state = container_identity(pid)
    PROC_CACHE[key] = (now, name, cid, state)
    return (name, cid, state)

def prune_proc_cache(now):
    for key in [key for key, value in PROC_CACHE.items() if now - value[0] > PROC_CACHE_TTL * 2]:
        PROC_CACHE.pop(key, None)

def start_ticks(pid):
    with open('/proc/%d/stat' % pid, 'rb') as stat:
        return int(stat.read().rsplit(b')', 1)[1].split()[19])

def container_names():
    return {item.get('id'): item.get('name') for item in container_snapshot.get('containers', [])}

def refresh_containers():
    global container_snapshot, container_version
    now = int(time.time() * 1000)
    snap = dict(instance=INSTANCE, sampled_at=now, quality='unsupported', containers=[])
    if not docker:
        if container_snapshot.get('quality') != 'unsupported' or container_snapshot.get('containers'):
            container_snapshot = snap
            container_version += 1
        return
    try:
        output = subprocess.check_output([docker, 'ps', '--no-trunc', '--format', '{{.ID}}\t{{.Names}}'],
            stderr=subprocess.DEVNULL, timeout=5)
        rows = []
        for line in output.decode('utf8', 'replace').splitlines():
            parts = line.split('\t')
            if len(parts) < 2:
                continue
            cid = parts[0].strip().lower()
            name = parts[1].strip()
            if re.fullmatch(r'[0-9a-f]{64}', cid) and name:
                rows.append(dict(id=cid, name=name[:64]))
        snap['containers'] = rows[:256]
        snap['quality'] = 'ok'
        container_snapshot = snap
        container_version += 1
    except (OSError, subprocess.SubprocessError):
        previous = container_snapshot
        snap['quality'] = 'error'
        if previous.get('containers'):
            snap['containers'] = previous.get('containers', [])
            snap['sampled_at'] = previous.get('sampled_at', now)
        if previous.get('quality') != 'error' or previous.get('containers') != snap['containers']:
            container_snapshot = snap
            container_version += 1

def active_jobs():
    jobs = []
    rows = query('compute-apps', 'gpu_uuid,pid,used_memory')
    if len(rows) > 1024:
        raise ValueError()
    with open('/proc/uptime') as uptime:
        boot = float(uptime.read().split()[0])
    names = container_names()
    prune_proc_cache(time.monotonic())
    for uuid, pid, used in rows:
        try:
            pid = int(pid)
            uid = os.stat('/proc/%d' % pid).st_uid
            try:
                user = pwd.getpwuid(uid).pw_name
            except KeyError:
                # Keep the process even when the account is not in /etc/passwd.
                user = 'uid:%d' % uid
            start = start_ticks(pid)
            name, cid, state = process_facts(pid, start)
            # Re-read the start clock tick after touching /proc: if it moved the
            # PID was recycled mid-lookup and the evidence is unusable.
            if start_ticks(pid) != start:
                continue
            runtime = max(0, int(boot - start / os.sysconf('SC_CLK_TCK')))
            item = dict(uuid=uuid, pid=pid, user=user, used_mb=number(used), runtime_s=runtime,
                start_ticks=start, process_name=name, container_state=state)
            if cid:
                item['container_id'] = cid
                cname = names.get(cid)
                if cname:
                    item['container_name'] = cname
            jobs.append(item)
        except (FileNotFoundError, ProcessLookupError):
            continue
    return jobs

def collect_containers():
    while True:
        started = time.monotonic()
        try:
            refresh_containers()
        except Exception:
            pass
        time.sleep(max(1, 60 - (time.monotonic() - started)))

def collect_jobs():
    while True:
        started = time.monotonic()
        try:
            result = dict(jobs=active_jobs(), jobs_quality='ok', jobs_sampled_at=int(time.time() * 1000))
        except (OSError, ValueError, KeyError, IndexError, subprocess.SubprocessError):
            result = dict(jobs_quality='error')
        observations.put(result)
        time.sleep(max(1, 10 - (time.monotonic() - started)))

def metric(handle, method, *args, wide=False, scale=1):
    function = getattr(lib, 'nvmlDeviceGet' + method, None)
    value = ct.c_ulonglong() if wide else ct.c_uint()
    if function and not function(handle, *args, ct.byref(value)):
        return value.value if scale == 1 else round(value.value / scale, 2)
    return None

def devices():
    count = ct.c_uint()
    if lib.nvmlInit_v2() or lib.nvmlDeviceGetCount_v2(ct.byref(count)):
        raise OSError()
    cards = []
    for index in range(count.value):
        handle = ct.c_void_p()
        uuid, name = ct.create_string_buffer(128), ct.create_string_buffer(128)
        if (lib.nvmlDeviceGetHandleByIndex_v2(index, ct.byref(handle)) or
                lib.nvmlDeviceGetUUID(handle, uuid, len(uuid)) or
                lib.nvmlDeviceGetName(handle, name, len(name))):
            raise OSError()
        cards.append((handle, dict(index=index, uuid=uuid.value.decode(), name=name.value.decode())))
    return cards

def gpu_readings():
    if not cards:
        if not smi:
            return []
        return [dict(index=int(index), uuid=uuid, name=name, util=number(util),
            temperature=number(temp), used_mb=number(used), total_mb=number(total))
            for index, uuid, name, util, temp, used, total in query('gpu',
            'index,uuid,name,utilization.gpu,temperature.gpu,memory.used,memory.total')]
    readings = []
    for handle, identity in cards:
        rates, mem, temp = (ct.c_uint * 2)(), (ct.c_ulonglong * 3)(), ct.c_uint()
        row = identity.copy()
        if not lib.nvmlDeviceGetUtilizationRates(handle, rates):
            row['util'] = rates[0]
            row['bandwidth_pct'] = rates[1]
        row['power_w'] = metric(handle, 'PowerUsage', scale=1000)
        row['clock_mhz'] = metric(handle, 'ClockInfo', 0)
        if refresh_slow:
            identity.update(power_limit_w=metric(handle, 'PowerManagementLimit', scale=1000),
                ecc_uncorrected=metric(handle, 'TotalEccErrors', 1, 0, wide=True),
                pcie_gen=metric(handle, 'CurrPcieLinkGeneration'), pcie_width=metric(handle, 'CurrPcieLinkWidth'))
            row.update(identity)
        if refresh_throttle:
            identity['throttle_mask'] = metric(handle, 'CurrentClocksThrottleReasons', wide=True)
            row.update(identity)
        if not lib.nvmlDeviceGetMemoryInfo(handle, mem):
            row.update(used_mb=mem[2] // 1048576, total_mb=mem[0] // 1048576)
        if not lib.nvmlDeviceGetTemperature(handle, 0, ct.byref(temp)):
            row['temperature'] = temp.value
        readings.append(row)
    return readings

smi = shutil.which('nvidia-smi')
docker = shutil.which('docker')
INSTANCE = machine_instance()
BOOT_ID = boot_id()
container_snapshot = dict(instance=INSTANCE, sampled_at=0, quality='unsupported', containers=[])
container_version = 0
try:
    lib = ct.CDLL('libnvidia-ml.so.1')
    cards = devices()
except (OSError, AttributeError):
    cards = []
source = 'nvml' if cards else ('nvidia-smi' if smi else 'proc')
interval = 5 if source == 'nvidia-smi' else int(sys.argv[1])
total, idle = cpu_ticks()
observations = queue.Queue(1)
# Docker inspection runs in its own thread so a slow or absent docker ps never
# delays job sampling, and it still works on hosts without nvidia-smi.
threading.Thread(target=collect_containers, daemon=True).start()
if smi:
    threading.Thread(target=collect_jobs, daemon=True).start()
started = time.monotonic()
deadline, slow_due, throttle_due = started + 1, 0, 0
misses = 0
sent_container_version = -1
while True:
    time.sleep(max(0, deadline - time.monotonic()))
    new_total, new_idle = cpu_ticks()
    cpu = round(100 * (1 - (new_idle - idle) / (new_total - total)), 2) if new_total > total else None
    total, idle = new_total, new_idle
    frame = dict(sampled_at=int(time.time() * 1000), cpu=cpu, memory=memory(),
                 source=source, interval_ms=interval * 1000, gpus=[])
    frame['instance'] = INSTANCE
    frame['boot_id'] = BOOT_ID
    # Send the container catalog only when it changed, not on every 1s frame.
    if container_version != sent_container_version:
        frame['containers'] = container_snapshot
        sent_container_version = container_version
    current = time.monotonic()
    refresh_slow, refresh_throttle = current >= slow_due, current >= throttle_due
    if refresh_slow:
        slow_due = current + 60
    if refresh_throttle:
        throttle_due = current + 5
    usage = resource.getrusage(resource.RUSAGE_SELF)
    frame['probe_cpu'] = round((usage.ru_utime + usage.ru_stime) * 100 / (current - started), 3)
    frame['probe_peak_kib'] = usage.ru_maxrss
    try:
        frame['gpus'] = gpu_readings()
    except (OSError, ValueError, AttributeError, subprocess.SubprocessError):
        frame['partial'] = True
    if source != 'proc' and not any('total_mb' in row for row in frame['gpus']):
        misses += 1
        frame['partial'] = True
    else:
        misses = 0
    if not smi:
        frame['jobs_quality'] = 'unsupported'
    else:
        try:
            frame.update(observations.get_nowait())
        except queue.Empty:
            pass
    try:
        print(json.dumps(frame, separators=(',', ':')), flush=True)
    except BrokenPipeError:
        break
    if misses >= 5:
        break
    deadline += interval
    if deadline <= time.monotonic():
        deadline = time.monotonic() + interval
SERVERMONITOR_LIVE`;
}
