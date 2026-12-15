export function liveCommand(interval: 1 | 5): string {
  return String.raw`exec python3 -I -u -B - ${interval === 5 ? 5 : 1} <<'SERVERMONITOR_LIVE'
import csv, ctypes as ct, json, os, pwd, queue, resource, shutil, subprocess, sys, threading, time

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

def active_jobs():
    jobs = []
    rows = query('compute-apps', 'gpu_uuid,pid,used_memory')
    if len(rows) > 1024:
        raise ValueError()
    with open('/proc/uptime') as uptime:
        boot = float(uptime.read().split()[0])
    for uuid, pid, used in rows:
        try:
            pid = int(pid)
            user = pwd.getpwuid(os.stat('/proc/%d' % pid).st_uid).pw_name
            with open('/proc/%d/stat' % pid, 'rb') as stat:
                start = int(stat.read().rsplit(b')', 1)[1].split()[19])
            runtime = max(0, int(boot - start / os.sysconf('SC_CLK_TCK')))
            jobs.append(dict(uuid=uuid, pid=pid, user=user, used_mb=number(used), runtime_s=runtime))
        except FileNotFoundError:
            continue
    return jobs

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
try:
    lib = ct.CDLL('libnvidia-ml.so.1')
    cards = devices()
except (OSError, AttributeError):
    cards = []
source = 'nvml' if cards else ('nvidia-smi' if smi else 'proc')
interval = 5 if source == 'nvidia-smi' else int(sys.argv[1])
total, idle = cpu_ticks()
observations = queue.Queue(1)
if smi:
    threading.Thread(target=collect_jobs, daemon=True).start()
started = time.monotonic()
deadline, slow_due, throttle_due = started + 1, 0, 0
misses = 0
while True:
    time.sleep(max(0, deadline - time.monotonic()))
    new_total, new_idle = cpu_ticks()
    cpu = round(100 * (1 - (new_idle - idle) / (new_total - total)), 2) if new_total > total else None
    total, idle = new_total, new_idle
    frame = dict(sampled_at=int(time.time() * 1000), cpu=cpu, memory=memory(),
                 source=source, interval_ms=interval * 1000, gpus=[])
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
