/**
 * Monthly digest built from `host_daily_summary` (one row per host).
 *
 * The weekly report is a fixed 7-day window, so a calendar-month aggregate needs
 * its own query. Output is intentionally small: subject + text + HTML, no new
 * template files.
 */
type SqliteDatabase = import('better-sqlite3').Database;

export interface MonthlyHostRow {
  host_name: string;
  host: string;
  samples: number;
  success: number;
  cpu_avg: number | null;
  cpu_max: number | null;
  memory_avg: number | null;
  disk_avg: number | null;
  gpu_avg: number | null;
  gpu_max: number | null;
}

export interface MonthlyReport {
  subject: string;
  textBody: string;
  htmlBody: string;
  hosts: MonthlyHostRow[];
  range: { start: string; end: string };
}

export interface MonthlyReportOptions {
  now?: Date;
  tz?: string;
  subjectPrefix?: string;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** First/last day of the month before `now` (local wall calendar). */
export function previousMonthRange(now: Date): { start: string; end: string } {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const first = new Date(Date.UTC(year, month - 1, 1));
  const last = new Date(Date.UTC(year, month, 0));
  const fmt = (date: Date) => `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
  return { start: fmt(first), end: fmt(last) };
}

function avg(sum: number | null, samples: number): number | null {
  if (sum === null || !Number.isFinite(sum) || samples <= 0) return null;
  return Math.round((sum / samples) * 10) / 10;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Builds the monthly digest for the calendar month before `now`. */
export function buildMonthlyReport(db: SqliteDatabase, options: MonthlyReportOptions = {}): MonthlyReport {
  const now = options.now ?? new Date();
  const tz = options.tz ?? 'UTC';
  const prefix = options.subjectPrefix || '[Server Monthly Report]';
  const range = previousMonthRange(now);
  const rows = db
    .prepare(
      `SELECT host_name, host,
              SUM(sample_count) AS samples,
              SUM(success_count) AS success,
              SUM(cpu_sum) AS cpu_sum, MAX(cpu_max) AS cpu_max,
              SUM(memory_pct_sum) AS memory_sum,
              SUM(disk_pct_sum) AS disk_sum,
              SUM(gpu_util_sum) AS gpu_sum, MAX(gpu_util_max) AS gpu_max
         FROM host_daily_summary
        WHERE day >= ? AND day <= ? AND tz = ?
        GROUP BY host_name
        ORDER BY host_name`,
    )
    .all(range.start, range.end, tz) as Array<Record<string, unknown>>;

  const hosts: MonthlyHostRow[] = rows.map((row) => {
    const samples = Number(row.samples) || 0;
    return {
      host_name: String(row.host_name ?? ''),
      host: String(row.host ?? ''),
      samples,
      success: Number(row.success) || 0,
      cpu_avg: avg(row.cpu_sum as number | null, samples),
      cpu_max: row.cpu_max === null ? null : Number(row.cpu_max),
      memory_avg: avg(row.memory_sum as number | null, samples),
      disk_avg: avg(row.disk_sum as number | null, samples),
      gpu_avg: avg(row.gpu_sum as number | null, samples),
      gpu_max: row.gpu_max === null ? null : Number(row.gpu_max),
    };
  });

  const subject = `${prefix} ${range.start} ~ ${range.end}`;
  const lines = hosts.map((host) => {
    const pct = (value: number | null) => (value === null ? '—' : `${value.toFixed(1)}%`);
    return `${host.host_name} (${host.host})  采样 ${host.samples} / 成功 ${host.success}  ` +
      `CPU 均 ${pct(host.cpu_avg)} 峰 ${pct(host.cpu_max)}  ` +
      `内存 均 ${pct(host.memory_avg)} 磁盘 均 ${pct(host.disk_avg)}  ` +
      `GPU 均 ${pct(host.gpu_avg)} 峰 ${pct(host.gpu_max)}`;
  });
  const textBody = hosts.length
    ? `${subject}\n\n${lines.join('\n')}\n`
    : `${subject}\n\n该月没有可用的日汇总数据。\n`;
  const htmlBody = `<h2>${escapeHtml(subject)}</h2>` +
    (hosts.length
      ? `<table border="1" cellpadding="6" cellspacing="0"><thead><tr><th>主机</th><th>采样</th><th>成功</th>` +
        `<th>CPU 均值</th><th>CPU 峰值</th><th>内存均值</th><th>磁盘均值</th><th>GPU 均值</th><th>GPU 峰值</th></tr></thead><tbody>` +
        hosts.map((host) =>
          `<tr><td>${escapeHtml(host.host_name)}</td><td>${host.samples}</td><td>${host.success}</td>` +
          `<td>${host.cpu_avg ?? '—'}</td><td>${host.cpu_max ?? '—'}</td><td>${host.memory_avg ?? '—'}</td>` +
          `<td>${host.disk_avg ?? '—'}</td><td>${host.gpu_avg ?? '—'}</td><td>${host.gpu_max ?? '—'}</td></tr>`,
        ).join('') +
        '</tbody></table>'
      : '<p>该月没有可用的日汇总数据。</p>');

  return { subject, textBody, htmlBody, hosts, range };
}
