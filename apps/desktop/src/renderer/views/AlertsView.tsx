/**
 * Alert centre: filters, bulk actions and a detail panel.
 *
 * Operators and admins acknowledge, assign, resolve, annotate and silence.
 * Self-scoped members only ever mark their own alerts as read — the server
 * enforces that split, the UI just mirrors it.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Identity } from '../../shared/types';
import type { AlertDetailResponse, AlertRow, AlertsResponse, HostsResponse } from '../api-types';
import { fetchJson, formatPercent, formatTime, postJson } from '../bridge';
import { Card, EmptyRow, ErrorBanner, Loading, Pill } from '../components';
import { ALERT_STATUS_FILTERS, alertsPath, alertStatusLabel, severityLabel, severityTone, type AlertStatusFilter } from '../nav';
import { usePolled } from '../usePoll';

interface Incident extends AlertRow {
  first_seen_at?: string;
  last_seen_at?: string;
  duration_seconds?: number;
  occurrence_count?: number;
  source_count?: number;
  notification_attempts?: number;
}

interface IncidentList extends AlertsResponse {
  alerts: Incident[];
  pagination?: { limit: number; offset: number; total: number };
}

interface IncidentDetail extends AlertDetailResponse {
  evidence?: { sampled_at: number; cpu: number | null; memory: number | null; max_gpu: number | null; max_vram: number | null; max_temp: number | null } | null;
  retries?: Array<{ channel: string; attempts: number; next_attempt_at: string; dead: number }>;
  alert: Incident;
  sources?: AlertRow[];
  attempts?: Array<{ at: string; kind: string; severity: string | null; channels: string }>;
}

const ATTEMPT_LABELS: Record<string, string> = {
  notification: '首次通知', retry: '重试', escalation: '升级', recovery: '恢复', manual: '手动通知',
};

export function incidentDuration(seconds: number): string {
  if (seconds < 60) return `${seconds} 秒`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} 小时 ${Math.floor(seconds % 3600 / 60)} 分钟`;
  return `${Math.floor(seconds / 86_400)} 天 ${Math.floor(seconds % 86_400 / 3600)} 小时`;
}

function IncidentPager({ offset, total, limit = 200, onChange }: {
  offset: number; total: number; limit?: number; onChange(offset: number): void;
}) {
  if (total <= limit && !offset) return null;
  return <div className="pager">
    <button type="button" className="btn-secondary" disabled={!offset} onClick={() => onChange(Math.max(offset - limit, 0))}>上一页</button>
    <span className="pager-note">{Math.floor(offset / limit) + 1} / {Math.max(1, Math.ceil(total / limit))} 页 · 共 {total} 条</span>
    <button type="button" className="btn-secondary" disabled={offset + limit >= total} onClick={() => onChange(offset + limit)}>下一页</button>
  </div>;
}

const RANGES: Array<{ value: string; label: string }> = [
  { value: '24h', label: '24 小时' },
  { value: '7d', label: '7 天' },
  { value: '30d', label: '30 天' },
  { value: '', label: '不限时间' },
];

const TIMELINE_KIND: Record<string, string> = {
  created: '创建',
  notified: '通知',
  assigned: '指派',
  acknowledged: '确认',
  acked: '确认',
  resolved: '解决',
  note: '备注',
  escalated: '升级',
  silenced: '静默',
  reopened: '重新打开',
};

/** Renders a timeline entry without assuming the server's key names. */
function timelineText(entry: Record<string, unknown>): { at: string; text: string } {
  const at = formatTime(entry['at'] ?? entry['created_at'] ?? entry['time'] ?? '');
  const parts: string[] = [];
  const kind = entry['kind'] ?? entry['type'] ?? entry['event'];
  if (typeof kind === 'string') parts.push(TIMELINE_KIND[kind] ?? kind);
  const actor = entry['actor'] ?? entry['by'] ?? entry['username'];
  if (typeof actor === 'string' && actor !== '') parts.push(actor);
  const note = entry['note'] ?? entry['message'] ?? entry['detail'] ?? entry['text'];
  if (typeof note === 'string' && note !== '') parts.push(note);
  return { at, text: parts.join(' · ') || JSON.stringify(entry) };
}

export function AlertsView(props: {
  identity: Identity;
  canManage: boolean;
  onOpenHost(name: string): void;
}): React.JSX.Element {
  const [status, setStatus] = useState<AlertStatusFilter>('active');
  const [range, setRange] = useState('');
  const [host, setHost] = useState('');
  const [assignee, setAssignee] = useState('');
  const [selected, setSelected] = useState<number[]>([]);
  const [openId, setOpenId] = useState<number | null>(null);
  const [maintenanceOpen, setMaintenanceOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const path = useMemo(
    () => alertsPath({ status, range, host, assignee }),
    [status, range, host, assignee],
  );
  const [page, setPage] = useState({ path, offset: 0 });
  const offset = page.path === path ? page.offset : 0;
  const { data, error, loading, reload } = usePolled<IncidentList>(`${path}&limit=50&offset=${offset}`, 15_000);
  useEffect(() => {
    setPage({ path, offset: 0 });
    setSelected([]);
  }, [path]);

  const [hostNames, setHostNames] = useState<string[]>([]);
  useEffect(() => {
    let cancelled = false;
    fetchJson<HostsResponse>(props.canManage ? '/api/overview' : '/api/my/hosts')
      .then((payload) => {
        if (cancelled) return;
        setHostNames(payload.hosts.map((row) => row.name).sort());
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [props.canManage]);

  const rows = data?.alerts ?? [];
  const counts = data?.counts ?? {};
  const activeIds = rows.map((row) => row.id);
  const chosen = selected.filter((id) => activeIds.includes(id));

  useEffect(() => {
    setSelected((current) => current.filter((id) => activeIds.includes(id)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  const runAction = useCallback(
    async (label: string, work: () => Promise<unknown>): Promise<void> => {
      setActionError(null);
      try {
        await work();
        setNotice(label);
        reload();
      } catch (cause) {
        setActionError(cause instanceof Error ? cause.message : '操作失败');
      }
    },
    [reload],
  );

  function toggle(id: number): void {
    setSelected((current) => (current.includes(id) ? current.filter((x) => x !== id) : [...current, id]));
  }

  const allChecked = rows.length > 0 && chosen.length === rows.length;

  return (
    <div className="home">
      <div className="home-head">
        <div>
          <h1>{props.canManage ? '告警中心' : '我的告警'}</h1>
          <p className="home-sub">
            {props.canManage
              ? `共 ${counts.total ?? '—'} 个告警事件 · 重复触发与通知尝试分别统计`
              : `仅显示与本人服务器账号相关的告警 · 共 ${counts.total ?? '—'} 条`}
            {notice ? ` ｜ ${notice}` : ''}
          </p>
        </div>
        <div className="home-head-actions">
          {props.canManage ? (
            <button type="button" className="btn-secondary" onClick={() => setMaintenanceOpen(true)}>
              计划维护
            </button>
          ) : null}
          <button type="button" className="btn-secondary" onClick={reload}>刷新</button>
        </div>
      </div>

      {error ? <ErrorBanner message={error} onRetry={reload} /> : null}
      {actionError ? <ErrorBanner message={actionError} /> : null}

      {data && <div className="alert-distribution">
        <span>活动 <b>{counts.active ?? 0}</b></span>
        <span>已确认 <b>{counts.acknowledged ?? 0}</b></span>
        <span>已解决 <b>{counts.resolved ?? 0}</b></span>
        <div aria-hidden="true">
          <i style={{ flex: counts.active ?? 0 }} /><i style={{ flex: counts.acknowledged ?? 0 }} /><i style={{ flex: counts.resolved ?? 0 }} />
        </div>
      </div>}
      <Card title="告警事件" hint={loading && !data ? '正在加载…' : `共 ${data?.pagination?.total ?? rows.length} 条`}>
        <div className="filter-bar">
          <div className="tabs" role="tablist">
            {ALERT_STATUS_FILTERS.map((value) => (
              <button
                key={value}
                type="button"
                role="tab"
                aria-selected={status === value}
                className={`tab${status === value ? ' is-active' : ''}`}
                onClick={() => setStatus(value)}
              >
                {alertStatusLabel(value)}
                {value !== 'all' && counts[value as 'active' | 'acknowledged' | 'resolved'] !== undefined ? (
                  <span className="tab-count">{counts[value as 'active' | 'acknowledged' | 'resolved']}</span>
                ) : null}
              </button>
            ))}
          </div>
          <div className="filter-fields">
            <label className="filter-field">
              <span>时间</span>
              <select value={range} onChange={(event) => setRange(event.target.value)}>
                {RANGES.map((item) => (
                  <option key={item.value} value={item.value}>{item.label}</option>
                ))}
              </select>
            </label>
            <label className="filter-field">
              <span>主机</span>
              <select value={host} onChange={(event) => setHost(event.target.value)}>
                <option value="">全部主机</option>
                {hostNames.map((name) => (
                  <option key={name} value={name}>{name}</option>
                ))}
              </select>
            </label>
            {props.canManage ? (
              <label className="filter-field">
                <span>负责人</span>
                <select value={assignee} onChange={(event) => setAssignee(event.target.value)}>
                  <option value="">全部</option>
                  {(data?.assignees ?? []).map((name) => (
                    <option key={name} value={name}>{name}</option>
                  ))}
                </select>
              </label>
            ) : null}
          </div>
        </div>

        {props.canManage && chosen.length > 0 ? (
          <div className="bulk-bar">
            <span>已选 {chosen.length} 条</span>
            <button
              type="button"
              className="btn-primary"
              onClick={() => void runAction(`已确认 ${chosen.length} 条告警`, () => postJson('/api/alerts/bulk/ack', { ids: chosen }).then(() => setSelected([])))}
            >
              批量确认
            </button>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => void runAction(`已静默 ${chosen.length} 条告警 24 小时`, () => postJson('/api/alerts/bulk/silence', { ids: chosen, hours: 24 }).then(() => setSelected([])))}
            >
              静默 24 小时
            </button>
            <button type="button" className="btn-secondary" onClick={() => setSelected([])}>清除选择</button>
          </div>
        ) : null}

        {loading && !data ? (
          <Loading />
        ) : (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  {props.canManage && status === 'active' ? (
                    <th style={{ width: 34 }}>
                      <input
                        type="checkbox"
                        aria-label="全选"
                        checked={allChecked}
                        onChange={() => setSelected(allChecked ? [] : rows.map((row) => row.id))}
                      />
                    </th>
                  ) : null}
                  <th>级别</th>
                  <th>告警</th>
                  <th>主机</th>
                  <th>负责人</th>
                  <th>状态</th>
                  <th>最近触发</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 ? (
                  <EmptyRow colSpan={props.canManage && status === 'active' ? 8 : 7} text="没有符合条件的告警" />
                ) : (
                  rows.map((row) => (
                    <AlertTableRow
                      key={row.id}
                      row={row}
                      canManage={props.canManage}
                      checkable={props.canManage && status === 'active'}
                      checked={chosen.includes(row.id)}
                      onToggle={() => toggle(row.id)}
                      onOpen={() => setOpenId(row.id)}
                    />
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
        {data?.pagination && <IncidentPager {...data.pagination} onChange={next => {
          setSelected([]);
          setPage({ path, offset: next });
        }} />}
      </Card>

      {openId !== null ? (
        <AlertDialog
          alertId={openId}
          identity={props.identity}
          canManage={props.canManage}
          onClose={() => setOpenId(null)}
          onChanged={(message) => {
            setNotice(message);
            reload();
          }}
          onOpenHost={(name) => {
            setOpenId(null);
            props.onOpenHost(name);
          }}
        />
      ) : null}

      {maintenanceOpen ? (
        <MaintenanceDialog
          hostNames={hostNames}
          onClose={() => setMaintenanceOpen(false)}
          onDone={(message) => {
            setMaintenanceOpen(false);
            setNotice(message);
            reload();
          }}
        />
      ) : null}
    </div>
  );
}

function toLocalInput(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Maintenance window: a silence that keeps existing alerts open, unlike the
 * bulk "silence" action. Suitable for planned GPU/disk work where the operator
 * still wants to see what fired.
 */
function MaintenanceDialog(props: {
  hostNames: string[];
  onClose(): void;
  onDone(message: string): void;
}): React.JSX.Element {
  const [scopeType, setScopeType] = useState<'all' | 'host'>('all');
  const [scope, setScope] = useState('');
  const [reason, setReason] = useState('');
  const [startsAt, setStartsAt] = useState(() => toLocalInput(new Date()));
  const [endsAt, setEndsAt] = useState(() => toLocalInput(new Date(Date.now() + 2 * 3_600_000)));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const valid = reason.trim() !== '' && startsAt !== '' && endsAt !== '' && (scopeType === 'all' || scope !== '');

  async function submit(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await postJson('/api/alerts/maintenance', {
        scope_type: scopeType,
        scope: scopeType === 'host' ? scope : '',
        reason: reason.trim(),
        starts_at: startsAt,
        ends_at: endsAt,
      });
      props.onDone('已创建维护窗口，期间新告警会被静默，已发生的告警保留');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '创建维护窗口失败');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" role="dialog" aria-label="计划维护">
      <div className="modal">
        <div className="modal-head">
          <h2>计划维护</h2>
          <button type="button" className="btn-link" disabled={busy} onClick={props.onClose}>关闭</button>
        </div>
        <p className="page-sub">在维护时间窗内，新产生的告警会被静默，已经触发的告警仍然保留并可见。</p>
        {error ? <p className="form-error">{error}</p> : null}
        <label className="form-field">
          <span>范围</span>
          <select value={scopeType} onChange={(event) => setScopeType(event.target.value as 'all' | 'host')}>
            <option value="all">全部主机</option>
            <option value="host">指定主机</option>
          </select>
        </label>
        {scopeType === 'host' ? (
          <label className="form-field">
            <span>主机</span>
            <select value={scope} onChange={(event) => setScope(event.target.value)}>
              <option value="">请选择主机</option>
              {props.hostNames.map((name) => (
                <option key={name} value={name}>{name}</option>
              ))}
            </select>
          </label>
        ) : null}
        <label className="form-field">
          <span>开始时间</span>
          <input type="datetime-local" value={startsAt} onChange={(event) => setStartsAt(event.target.value)} />
        </label>
        <label className="form-field">
          <span>结束时间</span>
          <input type="datetime-local" value={endsAt} onChange={(event) => setEndsAt(event.target.value)} />
        </label>
        <label className="form-field">
          <span>原因</span>
          <input
            type="text"
            placeholder="例如：更换 A100 服务器电源"
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
        </label>
        <div className="modal-actions">
          <button type="button" className="btn-primary" disabled={busy || !valid} onClick={() => void submit()}>
            创建维护窗口
          </button>
        </div>
      </div>
    </div>
  );
}

function AlertTableRow(props: {
  row: Incident;
  canManage: boolean;
  checkable: boolean;
  checked: boolean;
  onToggle(): void;
  onOpen(): void;
}): React.JSX.Element {
  const { row } = props;
  const unread = !props.canManage && !row.read_at;
  return (
    <tr className={`row-clickable${unread ? ' row-unread' : ''}`} onClick={props.onOpen}>
      {props.checkable ? (
        <td onClick={(event) => event.stopPropagation()}>
          <input type="checkbox" aria-label={`选择 ${row.title}`} checked={props.checked} onChange={props.onToggle} />
        </td>
      ) : null}
      <td><Pill text={severityLabel(row.severity)} tone={severityTone(row.severity)} /></td>
      <td>
        <span className="cell-strong" title={row.title}>{row.title}</span>
        {row.occurrence_count != null && <span className="cell-sub">
          触发 {row.occurrence_count} 次{row.duration_seconds != null && ` · 持续 ${incidentDuration(row.duration_seconds)}`}
        </span>}
        {unread ? <span className="cell-sub">未读</span> : null}
      </td>
      <td className="cell-muted">{row.host_name ?? '—'}</td>
      <td className="cell-muted">{row.assignee ?? '未指派'}</td>
      <td className="cell-muted">{alertStatusLabel(row.status)}</td>
      <td className="cell-muted" title={`首次触发 ${formatTime(row.first_seen_at ?? row.created_at)}`}>{formatTime(row.last_seen_at ?? row.created_at)}</td>
      <td className="cell-actions"><button type="button" className="btn-link" aria-label={`查看 ${row.title} 详情`}>详情</button></td>
    </tr>
  );
}

export function AlertDialog(props: {
  alertId: number;
  identity: Identity;
  canManage: boolean;
  onClose(): void;
  onChanged(message: string): void;
  onOpenHost(name: string): void;
}): React.JSX.Element {
  const [detail, setDetail] = useState<IncidentDetail | null>(null);
  const [sourceOffset, setSourceOffset] = useState(0);
  const [attemptOffset, setAttemptOffset] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [assignee, setAssignee] = useState('');

  useEffect(() => {
    let cancelled = false;
    const query = props.canManage ? `?source_offset=${sourceOffset}&attempt_offset=${attemptOffset}` : '';
    fetchJson<IncidentDetail>(`/api/alerts/${props.alertId}${query}`)
      .then((payload) => {
        if (cancelled) return;
        setDetail(payload);
        setError(null);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : '无法读取告警详情');
      });
    return () => {
      cancelled = true;
    };
  }, [props.alertId, props.canManage, sourceOffset, attemptOffset]);

  async function act(label: string, work: () => Promise<unknown>): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await work();
      props.onChanged(label);
      props.onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '操作失败');
    } finally {
      setBusy(false);
    }
  }

  const alert = detail?.alert ?? null;
  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" onClick={props.onClose}>
      <div className="modal modal-alert" onClick={(event) => event.stopPropagation()}>
        <div className="modal-head">
          <h2>{alert?.title ?? '告警详情'}</h2>
          <button type="button" className="btn-secondary" onClick={props.onClose}>关闭</button>
        </div>

        {error ? <ErrorBanner message={error} /> : null}
        {alert === null ? (
          <Loading text="正在读取告警详情…" />
        ) : (
          <>
            <dl className="kv">
              <dt>级别</dt><dd><Pill text={severityLabel(alert.severity)} tone={severityTone(alert.severity)} /></dd>
              <dt>状态</dt><dd>{alertStatusLabel(alert.status)}</dd>
              <dt>主机</dt>
              <dd>
                <button type="button" className="btn-link" onClick={() => props.onOpenHost(alert.host_name ?? '')}>
                  {alert.host_name ?? '—'}
                </button>
              </dd>
              <dt>负责人</dt><dd>{alert.assignee ?? '未指派'}</dd>
              <dt>首次触发</dt><dd>{formatTime(alert.first_seen_at ?? alert.created_at)}</dd>
              {alert.last_seen_at && <><dt>最近触发</dt><dd>{formatTime(alert.last_seen_at)}</dd></>}
              {alert.occurrence_count != null && <><dt>累计触发</dt><dd>{alert.occurrence_count} 次
                {alert.duration_seconds != null && ` · 持续 ${incidentDuration(alert.duration_seconds)}`}</dd></>}
              <dt>确认</dt><dd>{formatTime(alert.ack_at)}</dd>
              <dt>解决</dt><dd>{formatTime(alert.resolved_at)}</dd>
            </dl>
            {detail?.evidence && <dl className="kv">
              <dt>现场窗口</dt><dd>截至 {formatTime(new Date(detail.evidence.sampled_at).toISOString())} 的最近 10 分钟内峰值</dd>
              <dt>CPU / 内存</dt><dd>{formatPercent(detail.evidence.cpu)} / {formatPercent(detail.evidence.memory)}</dd>
              <dt>GPU / 显存</dt><dd>{formatPercent(detail.evidence.max_gpu)} / {formatPercent(detail.evidence.max_vram)} · {detail.evidence.max_temp ?? '—'} °C</dd>
            </dl>}
            {detail?.retries?.map((retry, index) => <p key={index} className="alert-message">{retry.channel} · {retry.attempts} 次尝试 · {retry.dead ? '重试已耗尽' : `下次重试 ${formatTime(retry.next_attempt_at)}`}</p>)}
            {alert.message ? <p className="alert-message">{alert.message}</p> : null}

            <div className="modal-actions">
              {props.canManage ? (
                <>
                  <button type="button" className="btn-primary" disabled={busy}
                    onClick={() => void act('已认领该告警', () => postJson(`/api/alerts/${alert.id}/assign`, { assignee: props.identity.username }))}>
                    认领给我
                  </button>
                  <button type="button" className="btn-secondary" disabled={busy}
                    onClick={() => void act('已解决该告警', () => postJson(`/api/alerts/${alert.id}/resolve`, { note: note || undefined }))}>
                    标记解决
                  </button>
                  <button type="button" className="btn-secondary" disabled={busy}
                    onClick={() => void act('已静默 24 小时', () => postJson('/api/alerts/bulk/silence', { ids: [alert.id], hours: 24 }))}>
                    静默 24 小时
                  </button>
                </>
              ) : alert.read_at ? (
                <span className="cell-muted">已读</span>
              ) : (
                <button type="button" className="btn-primary" disabled={busy}
                  onClick={() => void act('已标记为已读', () => postJson(`/api/alerts/${alert.id}/ack`))}>
                  标记已读
                </button>
              )}
            </div>

            {props.canManage ? (
              <div className="dialog-forms">
                <label className="field">
                  <span>指派给</span>
                  <div className="inline-form">
                    <input value={assignee} onChange={(event) => setAssignee(event.target.value)} placeholder="用户名" />
                    <button type="button" className="btn-secondary" disabled={busy || assignee.trim() === ''}
                      onClick={() => void act(`已指派给 ${assignee.trim()}`, () => postJson(`/api/alerts/${alert.id}/assign`, { assignee: assignee.trim() }))}>
                      指派
                    </button>
                    <button type="button" className="btn-secondary" disabled={busy}
                      onClick={() => void act('已取消指派', () => postJson(`/api/alerts/${alert.id}/assign`, { assignee: null }))}>
                      取消指派
                    </button>
                  </div>
                </label>
                <label className="field">
                  <span>备注</span>
                  <div className="inline-form">
                    <input value={note} onChange={(event) => setNote(event.target.value)} placeholder="处理说明（可选）" />
                    <button type="button" className="btn-secondary" disabled={busy || note.trim() === ''}
                      onClick={() => void act('已添加备注', () => postJson(`/api/alerts/${alert.id}/note`, { note: note.trim() }))}>
                      添加备注
                    </button>
                  </div>
                </label>
              </div>
            ) : null}

            {props.canManage && detail && <IncidentHistory detail={detail} sourceOffset={sourceOffset} attemptOffset={attemptOffset}
              onSources={setSourceOffset} onAttempts={setAttemptOffset} />}
            <h3 className="dialog-subtitle">处理记录</h3>
            {detail && detail.timeline.length > 0 ? (
              <ul className="timeline">
                {detail.timeline.map((entry, index) => {
                  const item = timelineText(entry);
                  return (
                    <li key={index}>
                      <span className="timeline-at">{item.at}</span>
                      <span className="timeline-text">{item.text}</span>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="cell-muted">暂无处理记录</p>
            )}
          </>
        )}
      </div>
    </div>
  );
}

export function IncidentHistory({ detail, sourceOffset, attemptOffset, onSources, onAttempts }: {
  detail: IncidentDetail; sourceOffset: number; attemptOffset: number;
  onSources(offset: number): void; onAttempts(offset: number): void;
}) {
  const { alert, sources, attempts } = detail;
  const sourceCount = alert.source_count ?? sources?.length ?? 0;
  const attemptCount = alert.notification_attempts ?? attempts?.length ?? 0;
  return <>
    {sources && <details>
      <summary className="dialog-subtitle">原始记录 · {sourceCount} 条</summary>
      <IncidentPager total={sourceCount} offset={sourceOffset} onChange={onSources} />
      <ul className="timeline">{sources.map(source => <li key={source.id}>
        <span className="timeline-at">{formatTime(source.created_at)}</span>
        <span className="timeline-text">#{source.id} · {severityLabel(source.severity)} · {source.title} · {alertStatusLabel(source.status)}
          {source.message && <span className="cell-sub">{source.message}</span>}</span>
      </li>)}</ul>
    </details>}
    {attempts && <details>
      <summary className="dialog-subtitle">通知尝试 · {attemptCount} 次</summary>
      <IncidentPager total={attemptCount} offset={attemptOffset} onChange={onAttempts} />
      {attemptCount === 0 && <p className="cell-muted">暂无通知尝试</p>}
      <ul className="timeline">{attempts.map((attempt, index) => <li key={index}>
        <span className="timeline-at">{formatTime(attempt.at)}</span>
        <span className="timeline-text">{ATTEMPT_LABELS[attempt.kind] ?? attempt.kind}
          {attempt.severity && ` · ${severityLabel(attempt.severity)}`} · {attempt.channels || '无成功渠道'}</span>
      </li>)}</ul>
    </details>}
  </>;
}
