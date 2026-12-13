/** Reports: preview a daily/weekly report, send it, browse recent sends. */
import { useState } from 'react';
import { Card, EmptyRow, ErrorBanner, Loading, Pill } from '../components';
import { fetchJson, postJson } from '../bridge';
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

export function ReportsView(): React.JSX.Element {
  const [variant, setVariant] = useState('technical');
  const [preview, setPreview] = useState<ReportPreview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [sending, setSending] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const history = usePolled<ReportHistory>('/api/reports/history', 60_000);

  async function loadPreview(): Promise<void> {
    setPreviewing(true);
    setError(null);
    try {
      const payload = await fetchJson<ReportPreview>(`/api/reports/preview?variant=${encodeURIComponent(variant)}`);
      setPreview(payload);
      setStatus(null);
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
      history.reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '发送失败');
    } finally {
      setSending(false);
    }
  }

  const runs = history.data?.runs ?? [];

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>报表</h1>
          <p className="page-sub">预览并按需发送日报/周报，查看最近的发送记录。</p>
        </div>
      </header>

      <Card
        title="报表预览"
        action={
          <div className="filter-fields">
            <select className="text-input" value={variant} onChange={(event) => setVariant(event.target.value)}>
              {VARIANTS.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
            </select>
            <button type="button" className="btn-secondary" disabled={previewing} onClick={() => void loadPreview()}>
              {previewing ? '生成中…' : '预览'}
            </button>
            <button type="button" className="btn-primary" disabled={sending} onClick={() => void send()}>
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
          <p className="muted">选择类型后点「预览」生成报表内容。</p>
        )}
      </Card>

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
                    <td className="mono small">{run.sent_at ?? run.created_at ?? '—'}</td>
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
