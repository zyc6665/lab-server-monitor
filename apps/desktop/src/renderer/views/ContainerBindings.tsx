/**
 * Administrator container ownership: list the observed containers on a host,
 * bind a container to a member account (exclusive) or mark it shared, correct
 * an existing binding, or revoke it — always with a recorded reason.
 *
 * The same file exports `ContainerClaimsReview`, the shared approval queue used
 * by both the server-users screen and the users-and-permissions screen.
 *
 * Electron does not implement `window.prompt`, so every reason is collected in
 * an in-app modal instead.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Container, Link2, RefreshCw, ShieldAlert, Unlink } from 'lucide-react';
import type {
  ClaimStatus, ContainerClaim, ContainerItem, ContainersResponse, UserHostRow,
} from '../api-types';
import { fetchJson, formatTime, postJson } from '../bridge';
import { confirmAction } from '../confirm';
import { Card, EmptyRow, ErrorBanner, Loading, Pill } from '../components';

export type ContainerFilter = 'all' | 'running' | 'gpu' | 'unbound' | 'shared' | 'offline';

export const CONTAINER_FILTERS: Array<{ id: ContainerFilter; label: string }> = [
  { id: 'running', label: '运行中' },
  { id: 'gpu', label: '占用 GPU' },
  { id: 'unbound', label: '未绑定' },
  { id: 'shared', label: '共享' },
  { id: 'offline', label: '离线' },
  { id: 'all', label: '全部' },
];

export function containerMatchesFilter(item: ContainerItem, filter: ContainerFilter): boolean {
  switch (filter) {
    case 'running': return item.running === true;
    case 'gpu': return item.on_gpu === true;
    case 'unbound': return !item.binding;
    case 'shared': return item.binding?.kind === 'shared';
    case 'offline': return item.running !== true;
    default: return true;
  }
}

const CLAIM_STATUS: Record<ClaimStatus, string> = {
  pending: '待审核', approved: '已通过', rejected: '已驳回', withdrawn: '已撤回',
};
const CLAIM_TONE: Record<ClaimStatus, 'ok' | 'warn' | 'danger' | 'muted'> = {
  pending: 'warn', approved: 'ok', rejected: 'danger', withdrawn: 'muted',
};
export function claimStatusLabel(status: string): string { return CLAIM_STATUS[status as ClaimStatus] ?? status; }
export function claimStatusTone(status: string): 'ok' | 'warn' | 'danger' | 'muted' {
  return CLAIM_TONE[status as ClaimStatus] ?? 'muted';
}
export function claimKindLabel(kind: string): string { return kind === 'release' ? '解绑' : '认领'; }

function bindingText(item: ContainerItem): string {
  if (!item.binding) return '未绑定';
  const who = item.binding.display_name || item.binding.account || '—';
  return `${item.binding.kind === 'shared' ? '共享' : '独占'} · ${who}`;
}

/**
 * Build the POST body for a binding. An exclusive binding carries the member
 * `link_id`; a shared binding carries a required contact `display_name`.
 * Correcting an existing binding names the `expected_binding_id` to replace.
 */
export function bindingPayload(input: {
  host: string; containerRef: string; kind: 'exclusive' | 'shared';
  linkId?: string; contact?: string; reason?: string; existingBindingId?: number | null;
}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    host: input.host,
    container_ref: input.containerRef,
    kind: input.kind,
    reason: input.reason?.trim() || undefined,
  };
  if (input.kind === 'exclusive') body.link_id = Number(input.linkId);
  else body.display_name = (input.contact ?? '').trim();
  if (input.existingBindingId != null) {
    body.replace = true;
    body.expected_binding_id = input.existingBindingId;
  }
  return body;
}

interface BindDialog {
  item: ContainerItem;
  kind: 'exclusive' | 'shared';
  linkId: string;
  contact: string;
  reason: string;
  error: string | null;
}

export function ContainerBindings(props: {
  hosts: UserHostRow[];
  canWrite: boolean;
  focus?: { host: string; ref: string } | null;
  onConsumedFocus?(): void;
  onNotice?(message: string | null): void;
  /** Fired after a bind/revoke so parent totals (e.g. per-account counts) refresh. */
  onChanged?(): void;
}): React.JSX.Element {
  const hostNames = props.hosts.map(row => row.name);
  const [host, setHost] = useState<string>(() => props.focus?.host ?? hostNames[0] ?? '');
  const [data, setData] = useState<ContainersResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<ContainerFilter>('running');
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<BindDialog | null>(null);
  const [revoke, setRevoke] = useState<{ item: ContainerItem; reason: string; error: string | null } | null>(null);
  // Guards against a slower response for an earlier host overwriting a newer one.
  const requestSeq = useRef(0);

  const load = (target = host): void => {
    if (!target) { setData(null); return; }
    const seq = ++requestSeq.current;
    setLoading(true);
    setError(null);
    fetchContainerData(target)
      .then(payload => { if (seq === requestSeq.current) setData(payload); })
      .catch((cause: unknown) => { if (seq === requestSeq.current) setError(cause instanceof Error ? cause.message : '读取容器清单失败'); })
      .finally(() => { if (seq === requestSeq.current) setLoading(false); });
  };

  useEffect(() => { if (!host && hostNames[0]) setHost(hostNames[0]); }, [host, hostNames]);
  useEffect(() => { if (props.canWrite) load(host); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [host, props.canWrite]);

  // Deep link from the GPU matrix: jump to the host and open its bind dialog.
  useEffect(() => { if (props.focus) setHost(props.focus.host); }, [props.focus]);
  useEffect(() => {
    // Wait for the focused host's own data so a fast host switch can't apply a
    // container reference against another host's list.
    if (!props.focus || !data || host !== props.focus.host) return;
    const match = data.containers.find(item => item.container_ref === props.focus!.ref);
    if (match) openBind(match);
    props.onConsumedFocus?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.focus, data, host]);

  const accounts = data?.accounts ?? [];
  // The catalog only exposes GPU use when the probe reported it; hide the
  // "占用 GPU" filter rather than show a permanently empty tab otherwise.
  const gpuFlagAvailable = data?.containers.some(item => item.on_gpu !== undefined) ?? false;
  const availableFilters = gpuFlagAvailable ? CONTAINER_FILTERS : CONTAINER_FILTERS.filter(option => option.id !== 'gpu');
  const rows = useMemo(() => (data?.containers ?? [])
    .filter(item => containerMatchesFilter(item, filter))
    .slice()
    .sort((left, right) => Number(right.running) - Number(left.running) || left.name.localeCompare(right.name)),
    [data, filter]);

  function openBind(item: ContainerItem): void {
    setDialog({
      item,
      kind: item.binding?.kind ?? 'exclusive',
      linkId: item.binding?.link_id ? String(item.binding.link_id) : '',
      contact: item.binding?.display_name ?? '',
      reason: '',
      error: null,
    });
  }

  async function submit(): Promise<void> {
    if (!dialog) return;
    const exclusive = dialog.kind === 'exclusive';
    if (exclusive && !dialog.linkId) { setDialog({ ...dialog, error: '请选择成员账号。' }); return; }
    if (!exclusive && dialog.contact.trim() === '') { setDialog({ ...dialog, error: '共享容器必须填写联系人。' }); return; }
    setBusy(true);
    setDialog({ ...dialog, error: null });
    try {
      // Correcting an existing binding must name the one we expect to replace.
      const body = bindingPayload({
        host: dialog.item.host,
        containerRef: dialog.item.container_ref,
        kind: dialog.kind,
        linkId: dialog.linkId,
        contact: dialog.contact,
        reason: dialog.reason,
        existingBindingId: dialog.item.binding?.id ?? null,
      });
      await postJson('/api/containers/bindings', body);
      props.onNotice?.(`已保存容器绑定 · ${dialog.item.name}`);
      setDialog(null);
      load();
      props.onChanged?.();
    } catch (cause) {
      setDialog({ ...dialog, error: cause instanceof Error ? cause.message : '保存绑定失败' });
    } finally {
      setBusy(false);
    }
  }

  async function confirmRevoke(): Promise<void> {
    if (!revoke?.item.binding) return;
    setBusy(true);
    setRevoke({ ...revoke, error: null });
    try {
      await postJson(`/api/containers/bindings/${revoke.item.binding.id}/revoke`, { reason: revoke.reason.trim() || undefined });
      props.onNotice?.(`已解绑 · ${revoke.item.name}`);
      setRevoke(null);
      load();
      props.onChanged?.();
    } catch (cause) {
      setRevoke(current => current ? { ...current, error: cause instanceof Error ? cause.message : '解绑失败' } : current);
    } finally {
      setBusy(false);
    }
  }

  if (!props.canWrite) {
    return <Card title="容器归属"><p className="settings-note">容器归属管理仅对管理员开放。</p></Card>;
  }

  const qualityText = data
    ? data.quality === 'unsupported' ? '该主机暂不支持容器识别'
      : data.quality === 'error' ? '容器识别失败，显示最近一次成功结果'
        : `采样于 ${formatTime(new Date(data.sampled_at).toISOString())}`
    : '';

  return (
    <Card title="容器归属" hint={data ? `${rows.length} / ${data.containers.length} 个容器` : '按主机查看容器'}
      action={<div className="page-actions">
        <select className="text-input" value={host} onChange={event => setHost(event.target.value)} aria-label="选择主机">
          {hostNames.map(name => <option key={name} value={name}>{name}</option>)}
        </select>
        <button type="button" className="btn-secondary" disabled={loading} onClick={() => load()}>
          <RefreshCw size={14} /> 刷新
        </button>
      </div>}>
      <div className="filter-fields">
        <div className="tabs" role="group" aria-label="容器筛选">
          {availableFilters.map(option => (
            <button key={option.id} type="button" className={filter === option.id ? 'tab is-active' : 'tab'}
              aria-pressed={filter === option.id} onClick={() => setFilter(option.id)}>
              {option.label}
            </button>
          ))}
        </div>
      </div>
      {data && data.quality !== 'ok' ? <p className="home-sub">{qualityText}</p> : null}
      {error ? <ErrorBanner message={error} onRetry={() => load()} /> : null}
      {loading && !data ? <Loading text="正在读取容器清单…" /> : (
        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th>容器</th>
                <th>引用</th>
                <th>状态</th>
                <th>绑定</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? <EmptyRow colSpan={5} text="没有符合条件的容器" /> : rows.map(item => (
                <tr key={item.container_ref}>
                  <td><span className="account-name"><Container size={14} />{item.name}</span></td>
                  <td className="cell-muted">{item.container_ref}</td>
                  <td>{item.running ? <Pill text="运行中" tone="ok" /> : <Pill text="离线" tone="muted" />}</td>
                  <td>
                    {item.binding
                      ? <Pill text={bindingText(item)} tone={item.binding.kind === 'shared' ? 'warn' : 'ok'} />
                      : <Pill text="未绑定" tone="muted" />}
                  </td>
                  <td className="cell-actions">
                    <button type="button" className="btn-link" disabled={busy} onClick={() => openBind(item)}>
                      <Link2 size={13} /> {item.binding ? '纠错' : '绑定'}
                    </button>
                    {item.binding ? <button type="button" className="btn-link btn-link-danger" disabled={busy}
                      onClick={() => setRevoke({ item, reason: '', error: null })}><Unlink size={13} /> 解绑</button> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {dialog ? (
        <div className="modal-backdrop" role="dialog" aria-label={`绑定容器 ${dialog.item.name}`}>
          <div className="modal">
            <div className="modal-head">
              <h2>绑定容器 · {dialog.item.name}</h2>
              <button type="button" className="btn-link" disabled={busy} onClick={() => setDialog(null)}>关闭</button>
            </div>
            <p className="settings-note">
              {dialog.item.host} · 引用 {dialog.item.container_ref}
              {dialog.item.binding ? ' · 已有绑定，保存将替换为新的归属' : ''}
            </p>
            <div className="filter-fields">
              <label className="field">
                <span>归属类型</span>
                <select className="text-input" value={dialog.kind}
                  onChange={event => setDialog({ ...dialog, kind: event.target.value as 'exclusive' | 'shared', error: null })}>
                  <option value="exclusive">独占（绑定到成员账号）</option>
                  <option value="shared">共享（仅记录联系人）</option>
                </select>
              </label>
              {dialog.kind === 'exclusive' ? (
                <label className="field">
                  <span>成员账号</span>
                  <select className="text-input" value={dialog.linkId}
                    onChange={event => setDialog({ ...dialog, linkId: event.target.value, error: null })}>
                    <option value="">请选择成员账号</option>
                    {accounts.map(account => (
                      <option key={account.link_id} value={account.link_id}>{account.display_name} · {account.account}</option>
                    ))}
                  </select>
                </label>
              ) : (
                <label className="field">
                  <span>联系人（必填）</span>
                  <input className="text-input" value={dialog.contact} placeholder="共享容器的联系人显示名"
                    onChange={event => setDialog({ ...dialog, contact: event.target.value, error: null })} />
                </label>
              )}
              <label className="field">
                <span>原因（可选）</span>
                <input className="text-input" value={dialog.reason} placeholder="例如：成员本人申请"
                  onChange={event => setDialog({ ...dialog, reason: event.target.value })} />
              </label>
            </div>
            {dialog.error ? <ErrorBanner message={dialog.error} /> : null}
            <div className="modal-actions">
              <button type="button" className="btn-secondary" disabled={busy} onClick={() => setDialog(null)}>取消</button>
              <button type="button" className="btn-primary" disabled={busy} onClick={() => void submit()}>保存绑定</button>
            </div>
          </div>
        </div>
      ) : null}

      {revoke ? (
        <div className="modal-backdrop" role="dialog" aria-label={`解绑容器 ${revoke.item.name}`}>
          <div className="modal">
            <div className="modal-head">
              <h2>解绑容器 · {revoke.item.name}</h2>
              <button type="button" className="btn-link" disabled={busy} onClick={() => setRevoke(null)}>关闭</button>
            </div>
            <p className="settings-note">解绑后该容器不再归属任何成员，历史观测仍保留。此操作会记入审计。</p>
            <label className="field">
              <span>原因（可选）</span>
              <input className="text-input" value={revoke.reason} placeholder="解绑原因"
                onChange={event => setRevoke({ ...revoke, reason: event.target.value, error: null })} />
            </label>
            {revoke.error ? <ErrorBanner message={revoke.error} /> : null}
            <div className="modal-actions">
              <button type="button" className="btn-secondary" disabled={busy} onClick={() => setRevoke(null)}>取消</button>
              <button type="button" className="btn-primary danger" disabled={busy} onClick={() => void confirmRevoke()}>确认解绑</button>
            </div>
          </div>
        </div>
      ) : null}
    </Card>
  );
}

function fetchContainerData(host: string): Promise<ContainersResponse> {
  return fetchJson<ContainersResponse>(`/api/containers?host=${encodeURIComponent(host)}`);
}

interface ClaimDecision { claim: ContainerClaim; action: 'approve' | 'reject'; reason: string; error: string | null }

/** Shared approval queue: approve or reject member container claims/releases. */
export function ContainerClaimsReview(props: {
  onNotice?(message: string | null): void;
  onError?(message: string | null): void;
}): React.JSX.Element {
  const [claims, setClaims] = useState<ContainerClaim[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const [decision, setDecision] = useState<ClaimDecision | null>(null);
  const [selected, setSelected] = useState<number[]>([]);
  const [batchBusy, setBatchBusy] = useState(false);

  const load = (): void => {
    setError(null);
    fetchJson<{ claims: ContainerClaim[] }>('/api/containers/claims?status=all')
      .then(payload => setClaims(payload.claims))
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : '读取认领申请失败'));
  };
  useEffect(() => { load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);

  async function confirmDecision(): Promise<void> {
    if (!decision) return;
    const { claim, action } = decision;
    setBusy(claim.id);
    setDecision({ ...decision, error: null });
    try {
      await postJson(`/api/containers/claims/${claim.id}/${action}`, { reason: decision.reason.trim() || undefined });
      props.onNotice?.(`已${action === 'approve' ? '通过' : '驳回'} · ${claim.name}`);
      setDecision(null);
      load();
    } catch (cause) {
      setDecision(current => current ? { ...current, error: cause instanceof Error ? cause.message : `${action === 'approve' ? '通过' : '驳回'}失败` } : current);
    } finally {
      setBusy(null);
    }
  }

  function toggle(id: number): void {
    setSelected((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  }

  async function runBatch(action: 'approve' | 'reject'): Promise<void> {
    if (selected.length === 0) return;
    if (action === 'reject' && !(await confirmAction({
      title: '批量驳回容器申请',
      message: `确定批量驳回所选的 ${selected.length} 条容器申请？`,
      confirmLabel: '批量驳回',
      danger: true,
    }))) return;
    setBatchBusy(true);
    let ok = 0;
    const failed: string[] = [];
    for (const id of selected) {
      try {
        await postJson(`/api/containers/claims/${id}/${action}`, {});
        ok += 1;
      } catch (cause) {
        failed.push(`#${id}：${cause instanceof Error ? cause.message : '失败'}`);
      }
    }
    setBatchBusy(false);
    setSelected([]);
    props.onNotice?.(`已${action === 'approve' ? '通过' : '驳回'} ${ok} 条申请${failed.length > 0 ? `，${failed.length} 条失败（${failed.slice(0, 3).join('；')}）` : ''}`);
    if (ok === 0 && failed.length > 0) props.onError?.(`批量操作失败：${failed.slice(0, 3).join('；')}`);
    load();
  }

  if (claims === null) {
    return error
      ? <Card title="容器认领审核"><ErrorBanner message={error} onRetry={load} /></Card>
      : <Loading text="正在读取认领申请…" />;
  }
  const pending = claims.filter(claim => claim.status === 'pending');
  const pendingIds = pending.map((claim) => claim.id);
  return (
    <Card title="容器认领审核" hint={`待审核 ${pending.length} 条 · 共 ${claims.length} 条`}
      action={<button type="button" className="btn-secondary" onClick={load}><RefreshCw size={14} /> 刷新</button>}>
      {error ? <ErrorBanner message={error} onRetry={load} /> : null}
      {selected.length > 0 ? (
        <div className="filter-bar" style={{ gap: 12, alignItems: 'center' }}>
          <span className="muted">已选 {selected.length} 条待审核申请</span>
          <button type="button" className="btn-primary" disabled={batchBusy} onClick={() => void runBatch('approve')}>批量通过</button>
          <button type="button" className="btn-primary danger" disabled={batchBusy} onClick={() => void runBatch('reject')}>批量驳回</button>
          <button type="button" className="btn-secondary" disabled={batchBusy} onClick={() => setSelected([])}>取消选择</button>
        </div>
      ) : null}
      <div className="table-scroll">
        <table className="data-table">
          <thead>
            <tr>
              <th><input type="checkbox" aria-label="选择全部待审核"
                checked={pendingIds.length > 0 && selected.length === pendingIds.length}
                onChange={(event) => setSelected(event.target.checked ? pendingIds : [])} /></th>
              <th>类型</th><th>成员</th><th>主机</th><th>容器</th><th>账号</th><th>原因</th><th>提交时间</th><th>状态</th><th>操作</th>
            </tr>
          </thead>
          <tbody>
            {claims.length === 0 ? <EmptyRow colSpan={10} text="没有容器认领申请" /> : claims.map(claim => (
              <tr key={claim.id}>
                <td>{claim.status === 'pending'
                  ? <input type="checkbox" aria-label={`选择申请 ${claim.id}`} checked={selected.includes(claim.id)} onChange={() => toggle(claim.id)} />
                  : null}</td>
                <td>{claimKindLabel(claim.kind)}</td>
                <td>{claim.display_name}</td>
                <td>{claim.host}</td>
                <td>{claim.name}</td>
                <td className="cell-muted">{claim.account}</td>
                <td className="cell-muted">{claim.reason ?? '—'}</td>
                <td className="cell-muted">{claim.created_at}</td>
                <td><Pill text={claimStatusLabel(claim.status)} tone={claimStatusTone(claim.status)} /></td>
                <td className="cell-actions">
                  {claim.status === 'pending' ? <>
                    <button type="button" className="btn-link" disabled={busy === claim.id}
                      onClick={() => setDecision({ claim, action: 'approve', reason: '', error: null })}>通过</button>
                    <button type="button" className="btn-link btn-link-danger" disabled={busy === claim.id}
                      onClick={() => setDecision({ claim, action: 'reject', reason: '', error: null })}>驳回</button>
                  </> : <span className="cell-muted"><ShieldAlert size={12} /> {claimStatusLabel(claim.status)}</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {decision ? (
        <div className="modal-backdrop" role="dialog" aria-label={`${decision.action === 'approve' ? '通过' : '驳回'}申请`}>
          <div className="modal">
            <div className="modal-head">
              <h2>{decision.action === 'approve' ? '通过' : '驳回'}申请 · {decision.claim.name}</h2>
              <button type="button" className="btn-link" disabled={busy !== null} onClick={() => setDecision(null)}>关闭</button>
            </div>
            <p className="settings-note">{decision.claim.display_name} · {decision.claim.host} · {decision.claim.account}</p>
            <label className="field">
              <span>原因（可选）</span>
              <input className="text-input" value={decision.reason} placeholder="审批备注"
                onChange={event => setDecision({ ...decision, reason: event.target.value, error: null })} />
            </label>
            {decision.error ? <ErrorBanner message={decision.error} /> : null}
            <div className="modal-actions">
              <button type="button" className="btn-secondary" disabled={busy !== null} onClick={() => setDecision(null)}>取消</button>
              <button type="button" className={decision.action === 'reject' ? 'btn-primary danger' : 'btn-primary'}
                disabled={busy !== null} onClick={() => void confirmDecision()}>
                {decision.action === 'approve' ? '确认通过' : '确认驳回'}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </Card>
  );
}
