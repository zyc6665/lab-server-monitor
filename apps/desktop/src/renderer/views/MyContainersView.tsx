/**
 * Member "我的容器" page: Docker container ownership grouped by the member's
 * linked hosts. Members claim a container against one of their server accounts
 * or ask to release a container they no longer own; an admin confirms the
 * request. Claiming only affects platform attribution, never server login or
 * container access.
 */
import { useEffect, useMemo, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type {
  ContainerClaim,
  MyAvailableContainer,
  MyContainerBinding,
  MyContainerCatalogStatus,
  MyContainersResponse,
} from '../api-types';
import { formatTime, fetchJson, sendJson } from '../bridge';
import { Card, EmptyRow, ErrorBanner, Loading, Pill } from '../components';
import { claimKindLabel, claimStatusLabel, claimStatusTone } from './ContainerBindings';

/** Hosts the member can manage on this page (account, container or claim). */
export function myContainerHosts(data: MyContainersResponse | null): string[] {
  const hosts = new Set<string>();
  for (const account of data?.accounts ?? []) hosts.add(account.host);
  for (const item of data?.containers ?? []) hosts.add(item.host);
  for (const claim of data?.claims ?? []) hosts.add(claim.host);
  return [...hosts].sort((left, right) => left.localeCompare(right));
}

/** Number of currently bound containers on one host. */
export function hostContainerCount(data: MyContainersResponse | null, host: string): number {
  return (data?.containers ?? []).filter((item) => item.host === host).length;
}

/** Live containers on one host that the member can pick for claiming. */
export function hostAvailableContainers(
  data: MyContainersResponse | null,
  host: string,
): MyAvailableContainer[] {
  return (data?.available ?? []).filter((item) => item.host === host);
}

/** Freshness/quality of one host's container catalog for the selection UI. */
export function hostCatalogStatus(
  data: MyContainersResponse | null,
  host: string,
): MyContainerCatalogStatus | undefined {
  return (data?.catalogs ?? []).find((item) => item.host === host);
}

export function MyContainersView(): React.JSX.Element {
  const [data, setData] = useState<MyContainersResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [host, setHost] = useState('');
  const [linkId, setLinkId] = useState('');
  const [selected, setSelected] = useState<string[]>([]);

  const load = (): void => {
    setError(null);
    fetchJson<MyContainersResponse>('/api/my/containers')
      .then((payload) => setData(payload))
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : '读取我的容器失败'));
  };
  useEffect(load, []);

  const hosts = useMemo(() => myContainerHosts(data), [data]);
  const currentHost = host && hosts.includes(host) ? host : hosts[0] ?? '';
  const accounts = (data?.accounts ?? []).filter((account) => account.host === currentHost);
  const bound = (data?.containers ?? []).filter((item) => item.host === currentHost);
  const claims = (data?.claims ?? []).filter((claim) => claim.host === currentHost);
  const available = useMemo(() => hostAvailableContainers(data, currentHost), [data, currentHost]);
  const catalog = hostCatalogStatus(data, currentHost);
  const serverSupportsList = data?.available !== undefined;

  function toggle(ref: string): void {
    setSelected((prev) => (prev.includes(ref) ? prev.filter((item) => item !== ref) : [...prev, ref]));
  }

  async function claim(): Promise<void> {
    if (!currentHost || !linkId || selected.length === 0) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    let ok = 0;
    const failed: string[] = [];
    for (const ref of selected) {
      try {
        await sendJson('POST', '/api/my/container-claims', {
          host: currentHost, link_id: Number(linkId), name: ref, kind: 'claim',
        });
        ok += 1;
      } catch (cause) {
        const name = available.find((item) => item.container_ref === ref)?.name ?? ref;
        failed.push(`${name}：${cause instanceof Error ? cause.message : '失败'}`);
      }
    }
    setSelected([]);
    if (ok > 0) setNotice(`已提交 ${ok} 个认领申请${failed.length > 0 ? `，${failed.length} 个未提交（${failed.slice(0, 3).join('；')}${failed.length > 3 ? '…' : ''}）` : ''}；管理员审核通过后生效。`);
    if (ok === 0 && failed.length > 0) setError(`认领申请未提交：${failed.slice(0, 3).join('；')}`);
    setBusy(false);
    load();
  }

  async function release(item: MyContainerBinding): Promise<void> {
    const bindingId = item.binding_id ?? item.id;
    if (!bindingId) return;
    if (!window.confirm(`申请解绑容器「${item.name ?? item.container_ref ?? ''}」？审批通过后停止个人归属。`)) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await sendJson('POST', '/api/my/container-claims', { kind: 'release', binding_id: bindingId });
      setNotice('已提交解绑申请，等待管理员确认。');
      load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '提交解绑申请失败');
    } finally { setBusy(false); }
  }

  async function withdraw(claimId: number): Promise<void> {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await sendJson('POST', `/api/my/container-claims/${claimId}/withdraw`, {});
      setNotice('已撤回申请。');
      load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '撤回申请失败');
    } finally { setBusy(false); }
  }

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>我的容器</h1>
          <p className="page-sub">按主机查看已认领的 Docker 容器，或提交新的认领 / 解绑申请。别名与容器归属只影响平台显示。</p>
        </div>
        <div className="page-actions">
          <button type="button" className="btn-secondary" disabled={busy} onClick={load}>
            <RefreshCw size={15} strokeWidth={2} /> 刷新
          </button>
        </div>
      </header>

      {error ? <ErrorBanner message={error} /> : null}
      {notice ? <p className="notice-line">{notice}</p> : null}

      {data === null ? <Loading text="正在读取我的容器…" /> : hosts.length === 0 ? (
        <Card title="我的容器"><EmptyRow colSpan={1} text="还没有可关联的服务器账号，请先在账号设置中申请账号绑定。" /></Card>
      ) : (
        <>
          <nav className="tabs access-tabs" role="tablist" aria-label="按主机查看我的容器">
            {hosts.map((item) => (
              <button key={item} type="button" role="tab" aria-selected={currentHost === item}
                className={`tab ${currentHost === item ? 'is-active' : ''}`}
                onClick={() => { setHost(item); setLinkId(''); setSelected([]); }}>
                {item} <span className="tab-count">{hostContainerCount(data, item)}</span>
              </button>
            ))}
          </nav>

          <Card title={`${currentHost} · 已认领容器`}
            hint={accounts.length > 0 ? `服务器账号：${accounts.map((account) => `${account.account}（${account.display_name}）`).join('、')}` : '暂无有效服务器账号'}>
            <div className="table-scroll">
              <table className="data-table">
                <thead><tr><th>容器</th><th>类型</th><th>绑定账号</th><th>状态</th><th>操作</th></tr></thead>
                <tbody>
                  {bound.length === 0 ? <EmptyRow colSpan={5} text="这台主机上还没有认领的容器" /> : bound.map((item) => (
                    <tr key={`${item.host}:${item.binding_id ?? item.id ?? item.container_ref ?? item.name}`}>
                      <td>
                        {item.name ?? item.container_ref ?? '—'}
                        {item.container_ref ? <span className="cell-note">{item.container_ref}</span> : null}
                      </td>
                      <td>{item.kind === 'shared' ? '共享' : '独占'}</td>
                      <td className="cell-muted">{item.account ?? '—'}</td>
                      <td><Pill text={item.running === false ? '离线' : item.running ? '运行中' : '未知'} tone={item.running ? 'ok' : 'muted'} /></td>
                      <td className="cell-actions">
                        {(item.binding_id ?? item.id) ? (
                          <button type="button" className="btn-link" disabled={busy} onClick={() => void release(item)}>申请解绑</button>
                        ) : <span className="cell-muted">—</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>

          <Card title="认领新容器" hint="选择本主机的服务器账号，勾选一个或多个运行中的容器">
            {accounts.length === 0 ? <p className="muted">该主机暂无有效服务器账号，无法认领容器。</p> : (
              <>
                <div className="filter-fields">
                  <label className="field">
                    <span>服务器账号</span>
                    <select className="text-input" value={linkId} onChange={(event) => setLinkId(event.target.value)}>
                      <option value="">请选择账号</option>
                      {accounts.map((account) => (
                        <option key={account.link_id} value={account.link_id}>{account.account}（{account.display_name}）</option>
                      ))}
                    </select>
                  </label>
                  <div className="field-actions">
                    <button type="button" className="btn-primary" disabled={busy || !linkId || selected.length === 0}
                      onClick={() => void claim()}>提交认领申请{selected.length > 0 ? `（${selected.length}）` : ''}</button>
                  </div>
                </div>
                {!serverSupportsList
                  ? <p className="muted small">当前服务端版本不支持列出已有容器，请升级服务端后重试。</p>
                  : catalog && !catalog.fresh
                    ? <p className="muted small">该主机的容器清单暂不可用或已过期，请稍后点击「刷新」再试。</p>
                    : available.length === 0
                      ? <p className="muted small">该主机当前没有可认领的运行中容器；已归属的容器需要管理员在「容器归属」中调整。</p>
                      : (
                        <div className="field">
                          <span>运行中的容器（可多选）</span>
                          <div className="muted small" style={{ margin: '2px 0 6px' }}>
                            <button type="button" className="btn-link" onClick={() => setSelected(available.map((item) => item.container_ref))}>全选</button>
                            <button type="button" className="btn-link" onClick={() => setSelected([])}>清空</button>
                            <span className="cell-muted">已选 {selected.length} / {available.length}</span>
                          </div>
                          <div className="checklist" style={{ display: 'flex', flexWrap: 'wrap', gap: '8px 20px' }}>
                            {available.map((item) => (
                              <label key={`${item.host}:${item.container_ref}`} className="check-inline">
                                <input type="checkbox" checked={selected.includes(item.container_ref)}
                                  onChange={() => toggle(item.container_ref)} />
                                {item.name}
                                <span className="cell-note">{item.container_ref}{item.on_gpu ? ' · 占用 GPU' : ''}</span>
                              </label>
                            ))}
                          </div>
                        </div>
                      )}
              </>
            )}
            <p className="muted small">认领审批只影响平台上的作业归属，不改变服务器登录、终端或容器权限。</p>
          </Card>

          <Card title={`${currentHost} · 我的申请`} hint="认领与解绑申请均由管理员确认">
            <div className="table-scroll">
              <table className="data-table">
                <thead><tr><th>类型</th><th>容器</th><th>状态</th><th>原因</th><th>提交时间</th><th>操作</th></tr></thead>
                <tbody>
                  {claims.length === 0 ? <EmptyRow colSpan={6} text="这台主机上还没有提交过申请" /> : claims.map((claim: ContainerClaim) => (
                    <tr key={claim.id}>
                      <td>{claimKindLabel(claim.kind)}</td>
                      <td>
                        {claim.name || claim.container_ref || '—'}
                        {claim.container_ref ? <span className="cell-note">{claim.container_ref}</span> : null}
                      </td>
                      <td><Pill text={claimStatusLabel(claim.status)} tone={claimStatusTone(claim.status)} /></td>
                      <td className="cell-muted">{claim.reason ?? '—'}</td>
                      <td className="cell-muted">{formatTime(claim.created_at)}</td>
                      <td className="cell-actions">
                        {claim.status === 'pending'
                          ? <button type="button" className="btn-link" disabled={busy} onClick={() => void withdraw(claim.id)}>撤回</button>
                          : <span className="cell-muted">—</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        </>
      )}
    </div>
  );
}