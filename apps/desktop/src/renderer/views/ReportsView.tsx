/** Reports: preview a daily/weekly report, send it, browse recent sends. */
import { useState } from 'react';
import { Card, EmptyRow, ErrorBanner, Loading, Pill } from '../components';
import { fetchJson, formatNumber, formatPercent, formatTime, postJson } from '../bridge';
import type { OperationsResponse } from '../api-types';
import { usePolled } from '../usePoll';

interface ReportPreview {
  variant: string;
  subject: string;
  text: string;
  html: string;
}

interface ReportRun {
  id: number;
  kind?: string | null;
  variant?: string | null;
  status?: string | null;
  recipients?: string | string[] | null;
  error?: string | null;
  created_at?: string | null;
  sent_at?: string | null;
}

interface ReportHistory {
  runs: ReportRun[];
}

const VARIANTS = [
  { value: 'technical', label: '日报（技术版）' },
  { value: 'executive', label: '日报（管理层版）' },
  { value: 'weekly', label: '周报' },
];

/** Chinese label for a report variant. */
export function reportVariantLabel(value: string | null | undefined): string {
  return VARIANTS.find((item) => item.value === value)?.label ?? (value || '—');
}

/** Pill tone for a report run status. */
export function reportStatusTone(status: string | null | undefined): 'ok' | 'warn' | 'danger' | 'muted' {
  if (status === 'sent' || status === 'ok') return 'ok';
  if (status === 'error' || status === 'failed') return 'danger';
  if (status === 'skipped') return 'warn';
  return 'muted';
}

/** Chinese label for a report run status. */
export function reportStatusLabel(status: string | null | undefined): string {
  if (status === 'sent' || status === 'ok') return '已发送';
  if (status === 'error' || status === 'failed') return '发送失败';
  if (status === 'skipped') return '已跳过';
  if (status === 'running') return '发送中';
  return status || '—';
}

/** Joins a recipients value that may be a string or a list. */
export function recipientsLabel(value: ReportRun['recipients']): string {
  if (Array.isArray(value)) return value.join('、') || '—';
  return value || '—';
}

interface Capacity {
  hosts: Array<{ host_name: string; metrics: Array<{ label: string; current: number | null; threshold: number;
    slope_per_day: number | null; days_to_threshold: number | null; status: string }> }>;
}

function ResourceReport() {
  const resources = usePolled<OperationsResponse>('/api/operations', 300_000);
  const capacity = usePolled<Capacity>('/api/overview/capacity?days=30', 300_000);
  const week = resources.data?.telemetry?.week ?? [];
  const forecasts = capacity.data?.hosts?.flatMap(host => host.metrics.map(metric => ({ ...metric, host: host.host_name }))) ?? [];
  return <>
    <Card title="资源使用" hint="最近 168 个小时桶 · CPU 按样本、GPU 和功耗按卡均值 · 邮件周报按上一自然周统计">
      {resources.error && <ErrorBanner message={resources.error} onRetry={resources.reload} />}
      <div className="table-scroll"><table className="data-table"><thead><tr>
        <th>主机</th><th>CPU</th><th>GPU</th><th>平均功耗</th><th>最高温度</th><th>有效 / 预期</th><th>有效率</th>
      </tr></thead><tbody>{week.map(row => <tr key={row.host}><td>{row.host}</td><td>{formatPercent(row.cpu)}</td><td>{formatPercent(row.gpu)}</td>
        <td>{formatNumber(row.power, 1)} W</td><td>{formatNumber(row.max_temp)} °C</td><td>{row.valid} / {row.expected}</td>
        <td>{row.expected ? formatPercent(100 * row.valid / row.expected) : '—'}</td></tr>)}
        {!week.length && <EmptyRow colSpan={7} text={resources.loading ? '正在读取…' : '暂无小时汇总'} />}
      </tbody></table></div>
    </Card>
    <Card title="容量趋势" hint="基于近 30 天巡检汇总线性估算，结果随负载变化">
      {capacity.error && <ErrorBanner message={capacity.error} onRetry={capacity.reload} />}
      <div className="table-scroll"><table className="data-table"><thead><tr>
        <th>主机</th><th>指标</th><th>最近值</th><th>阈值</th><th>每日变化（百分点）</th><th>预计触及阈值</th>
      </tr></thead><tbody>{forecasts.map(row => <tr key={`${row.host}/${row.label}`}><td>{row.host}</td><td>{row.label}</td>
        <td>{formatPercent(row.current)}</td><td>{formatPercent(row.threshold)}</td><td>{formatNumber(row.slope_per_day, 2)}</td>
        <td><Pill tone={row.status === 'critical' ? 'danger' : row.status === 'warning' ? 'warn' : 'muted'}
          text={row.status === 'insufficient_data' ? '数据不足' : row.days_to_threshold == null ? '趋势平稳' : row.days_to_threshold === 0 ? '已达到' : `约 ${Math.ceil(row.days_to_threshold)} 天`} /></td></tr>)}
        {!forecasts.length && <EmptyRow colSpan={6} text={capacity.loading ? '正在读取…' : '暂无预测'} />}
      </tbody></table></div>
    </Card>
  </>;
}

export function ReportsView({ admin = false }: { admin?: boolean }): React.JSX.Element {
  const [variant, setVariant] = useState('technical');
  const [preview, setPreview] = useState<ReportPreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [sending, setSending] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const history = usePolled<ReportHistory>('/api/reports/history', 60_000);

  async function loadPreview(): Promise<void> {
    setPreviewing(true);
    setPreview(null);
    setStatus(null);
    setError(null);
    try {
      const payload = await fetchJson<ReportPreview>(`/api/reports/preview?variant=${encodeURIComponent(variant)}`);
      setPreview(payload);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '预览失败');
    } finally {
      setPreviewing(false);
    }
  }

  async function send(): Promise<void> {
    setSending(true);
    setError(null);
    setStatus(null);
    try {
      const payload = await postJson<{ ok?: boolean; subject?: string }>('/api/reports/send', { variant });
      setStatus(payload.ok ? `已发送：${payload.subject ?? ''}` : '发送请求已提交');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '发送失败');
    } finally {
      setSending(false);
      history.reload();
    }
  }

  const runs = history.data?.runs ?? [];

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>报表</h1>
          <p className="page-sub">日报使用最近一次采集快照，周报汇总上一自然周。邮件收件人可在系统管理 → 设置 → 邮件发送中配置。</p>
        </div>
      </header>

      <Card
        title="报表预览"
        action={
          <div className="filter-fields">
            <select className="text-input" value={variant} disabled={previewing || sending} onChange={(event) => {
              setVariant(event.target.value);
              setPreview(null);
              setError(null);
              setStatus(null);
            }}>
              {VARIANTS.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
            </select>
            <button type="button" className="btn-secondary" disabled={previewing || sending} onClick={() => void loadPreview()}>
              {previewing ? '生成中…' : '预览'}
            </button>
            <button type="button" className="btn-primary" disabled={previewing || sending} onClick={() => void send()}>
              {sending ? '发送中…' : '立即发送'}
            </button>
          </div>
        }
      >
        {error ? <ErrorBanner message={error} /> : null}
        {status ? <p className="notice-line">{status}</p> : null}
        {preview ? (
          <div className="report-preview">
            <p className="report-subject">{preview.subject}</p>
            <pre className="report-text">{preview.text}</pre>
          </div>
        ) : (
            <div className="report-empty"><span aria-hidden="true"><i /><i /><i /><i /><i /></span>
              {previewing ? '正在生成报表…' : '选择报表类型，点击「预览」查看正文'}
            </div>
        )}
      </Card>

      {admin && <ResourceReport />}
      <Card
        title="最近发送"
        hint={history.error ? history.error : undefined}
        action={<button type="button" className="btn-secondary" onClick={history.reload}>刷新</button>}
      >
        {history.loading && !history.data ? <Loading text="正在加载发送记录…" /> : null}
        {history.data ? (
          <div className="table-scroll">
            <table className="data-table">
              <thead><tr><th>时间</th><th>类型</th><th>状态</th><th>收件人</th><th>错误</th></tr></thead>
              <tbody>
                {runs.length === 0 ? <EmptyRow colSpan={5} text="还没有发送记录。" /> : null}
                {runs.map((run) => (
                  <tr key={run.id}>
                    <td className="mono small" title={run.sent_at ?? run.created_at ?? ''}>{formatTime(run.sent_at ?? run.created_at)}</td>
                    <td>{reportVariantLabel(run.variant)}</td>
                    <td><Pill text={reportStatusLabel(run.status)} tone={reportStatusTone(run.status)} /></td>
                    <td className="muted small">{recipientsLabel(run.recipients)}</td>
                    <td className="muted small">{run.error ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
      </Card>
    </div>
  );
}
