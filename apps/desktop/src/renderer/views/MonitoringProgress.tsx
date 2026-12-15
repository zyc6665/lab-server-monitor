import type { CompletedHours, UsageScanState } from '../api-types';
import { formatTime } from '../bridge';
import { Card, Pill } from '../components';

export function HourStrip({ host, report, end }: { host: string; report?: CompletedHours; end: number }) {
  const timeline = report?.timeline ?? Array<number | null>(24).fill(null);
  return <div className="coverage-row">
    <strong>{host}</strong>
    <div className="coverage-strip" aria-label={`${host} 过去 24 个整点时段`}>
      {timeline.map((value, index) => {
        const time = new Date(end - (24 - index) * 3600000);
        const coverage = report?.coverage?.[index];
        const level = Math.min(value ?? 0, coverage ?? 100);
        const quality = value == null ? '无记录' : `有效率 ${value.toFixed(2)}% · 覆盖率 ${coverage == null ? '未知' : coverage.toFixed(2) + '%'}`;
        const label = `${formatTime(time.toISOString())} 起 · ${quality}`;
        return <span key={index} role="img" aria-label={label} title={label}
          data-level={value == null ? 'missing' : level >= 99 ? 'good' : level >= 95 ? 'fair' : 'poor'} />;
      })}
    </div>
    <span>有记录 {report?.hours ?? 0}/24 · 有效 {report?.valid ?? 0}/{report?.expected ?? 0} 点</span>
  </div>;
}

export function ScanProgress({ status }: { status: UsageScanState }) {
  const errors = Object.entries(status.errors ?? {});
  if (!status.running && !errors.length) return null;
  const started = Date.parse(status.started_at ?? '');
  const minutes = Math.max(0, Math.floor((Date.now() - started) / 60000));
  const elapsed = Number.isFinite(minutes) && status.running ? ` · 已运行 ${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分` : '';
  const active = status.active_hosts ?? (status.current_host ? [status] : []);
  return <Card title={status.running ? '正在扫描账号与目录' : '上次扫描有异常'}
    hint={`已完成 ${status.hosts_done ?? 0}/${status.hosts_total ?? 0} 台 · 失败 ${status.hosts_failed ?? errors.length} 台${elapsed}`}>
    {active.map(host => <div className="scan-lane" key={host.current_host}>
      <strong>{host.current_host}</strong>
      <progress aria-label={`${host.current_host} 账号扫描进度`} value={host.accounts_done ?? 0} max={host.accounts_total || 1} />
      <span>{host.accounts_done ?? 0}/{host.accounts_total ?? 0}</span>
      <span>当前 {host.current_account || '读取账号'}{host.next_account && ` · 下一项 ${host.next_account}`}</span>
    </div>)}
    {errors.map(([host, message]) => <div className="gpu-rules" key={host}><Pill text={host} tone="danger" />{message}</div>)}
  </Card>;
}
