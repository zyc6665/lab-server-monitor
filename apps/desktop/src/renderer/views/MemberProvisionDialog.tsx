/**
 * Per-member server account provisioning & management modal, plus shared
 * host-selection grid and live bulk-provisioning progress panel used by both
 * onboarding (new platform account) and follow-up host provisioning.
 */
import { useEffect, useMemo, useState } from 'react';
import type {
  AccessHostOption,
  AccessOptionsResponse,
  MemberRow,
  UserPlan,
  UsersResponse,
} from '../api-types';
import { ApiRequestError, fetchJson, postJson } from '../bridge';
import { ErrorBanner, Loading, Pill } from '../components';
import {
  CredentialBanner,
  generateStrongPassword,
  PasswordInput,
  suggestLinuxAccount,
  validateLinuxAccountName,
  validateLinuxPassword,
  type OnboardingCredential,
} from '../password-utils';
import type { UserOperation } from '../users-admin';
import { AccountAdminDialog } from './AccountAdminDialog';

export interface BulkPlanSkipped {
  display_name?: string;
  host?: string;
  reason: string;
}

export interface BulkPlanTarget {
  host: string;
  account: string;
  display_name: string;
  blocked: boolean;
  plan: UserPlan | null;
}

export interface BulkPlanBatch {
  batch_id: string;
  plans: BulkPlanTarget[];
  skipped: BulkPlanSkipped[];
}

export interface BulkJob {
  state: string;
  ok: boolean | null;
  error?: string;
}

export interface BulkProgress {
  finished_at: string | null;
  started_at: string | null;
  succeeded: number;
  failed: number;
  pending: number;
  items: { host: string; account: string; job: BulkJob | null }[];
}

export function hostProvisionReason(host: AccessHostOption, writeEnabled: boolean): string | null {
  if (!writeEnabled) return '未开启全局写开关';
  if (!host.allow_user_write) return '主机未允许写操作';
  if (!host.sudo_ok) return '未配置 sudo 密码';
  return null;
}

export function ProvisionHostGrid(props: {
  hosts: AccessHostOption[];
  writeEnabled: boolean;
  selected: string[];
  onChange: (next: string[]) => void;
  existingByHost?: Map<string, string>;
  disabled?: boolean;
  emptyText?: string;
}): React.JSX.Element {
  const selectable = useMemo(
    () => props.hosts.filter(
      (h) => !props.existingByHost?.has(h.name) && hostProvisionReason(h, props.writeEnabled) === null,
    ),
    [props.hosts, props.existingByHost, props.writeEnabled],
  );
  const allSelected = selectable.length > 0 && selectable.every((h) => props.selected.includes(h.name));

  function toggle(name: string): void {
    if (props.disabled) return;
    props.onChange(
      props.selected.includes(name)
        ? props.selected.filter((item) => item !== name)
        : [...props.selected, name],
    );
  }

  return (
    <div className="provision-hosts-wrap">
      <div className="provision-hosts-bar">
        <span className="muted small">
          可开通主机 {selectable.length} / {props.hosts.length} 台
          {props.selected.length > 0 ? ` · 已选 ${props.selected.length} 台` : ' · 可不选、单选或多选'}
        </span>
        {selectable.length > 0 ? (
          <div className="page-actions">
            <button
              type="button"
              className="btn-link"
              disabled={props.disabled}
              onClick={() => props.onChange(allSelected ? [] : selectable.map((h) => h.name))}
            >
              {allSelected ? '清空已选' : '全选可开通'}
            </button>
            {props.selected.length > 0 && !allSelected ? (
              <button
                type="button"
                className="btn-link"
                disabled={props.disabled}
                onClick={() => props.onChange([])}
              >
                清空
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      {!props.writeEnabled ? (
        <p className="provision-warn">
          全局「账号写操作总开关」未开启，暂时只能创建平台账号；如需远程开通服务器账号，请前往「设置 → 高级设置 → 服务器用户监控」开启。
        </p>
      ) : null}

      {props.hosts.length === 0 ? (
        <p className="muted small">{props.emptyText ?? '暂无受监控主机'}</p>
      ) : (
        <div className="provision-host-grid">
          {props.hosts.map((host) => {
            const existingAccount = props.existingByHost?.get(host.name);
            const reason = existingAccount ? null : hostProvisionReason(host, props.writeEnabled);
            const locked = Boolean(existingAccount) || reason !== null;
            const checked = props.selected.includes(host.name);
            const meta = [host.group, ...host.tags].filter(Boolean).join(' · ');
            return (
              <label
                key={host.name}
                className={`provision-host-card${checked ? ' is-selected' : ''}${locked ? ' is-disabled' : ''}${existingAccount ? ' is-existing' : ''}`}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={props.disabled || locked}
                  onChange={() => toggle(host.name)}
                />
                <span className="provision-host-info">
                  <span className="provision-host-name">{host.name}</span>
                  {meta ? <span className="provision-host-meta">{meta}</span> : null}
                </span>
                {existingAccount ? (
                  <Pill text={`已开通 · ${existingAccount}`} tone="ok" />
                ) : reason ? (
                  <Pill text={reason} tone="muted" />
                ) : checked ? (
                  <Pill text="将开通" tone="ok" />
                ) : null}
              </label>
            );
          })}
        </div>
      )}
    </div>
  );
}

function batchJobTone(job: BulkJob | null | undefined, blocked: boolean, finished: boolean): { text: string; tone: 'ok' | 'warn' | 'danger' | 'muted' } {
  if (blocked) return { text: '不可执行', tone: 'danger' };
  if (!job) return { text: finished ? '未执行' : '等待中', tone: 'muted' };
  if (job.state === 'running') return { text: '执行中…', tone: 'warn' };
  return job.ok ? { text: '已开通', tone: 'ok' } : { text: `失败 · ${job.error || '未知原因'}`, tone: 'danger' };
}

export function BatchExecutionTable(props: {
  batch: BulkPlanBatch;
  progress: BulkProgress | null;
  submitted: boolean;
}): React.JSX.Element {
  const jobs = new Map(props.progress?.items.map((item) => [`${item.host}/${item.account}`, item.job]));
  const finished = Boolean(props.progress?.finished_at);
  return (
    <div className="admin-stack">
      <div className="provision-summary-line">
        <span>共 {props.batch.plans.length} 台</span>
        {props.progress ? (
          <>
            <span>· {finished ? '执行结束' : '正在开通…'}</span>
            <span>· 成功 <strong>{props.progress.succeeded}</strong></span>
            {props.progress.failed > 0 ? <span className="audit-error">· 失败 {props.progress.failed}</span> : null}
            {!finished && props.progress.pending > 0 ? <span>· 等待 {props.progress.pending}</span> : null}
          </>
        ) : (
          <span>· 可执行 {props.batch.plans.filter((p) => !p.blocked).length} 台</span>
        )}
      </div>

      {props.batch.skipped.length > 0 ? (
        <details className="form-advanced">
          <summary>已跳过 {props.batch.skipped.length} 项</summary>
          {props.batch.skipped.map((item, idx) => (
            <p key={idx} className="muted small" style={{ margin: '4px 0' }}>
              {[item.host, item.display_name, item.reason].filter(Boolean).join(' · ')}
            </p>
          ))}
        </details>
      ) : null}

      <div className="table-scroll">
        <table className="data-table">
          <thead>
            <tr>
              <th>主机</th>
              <th>Linux 账号</th>
              <th>状态</th>
              <th>命令详情</th>
            </tr>
          </thead>
          <tbody>
            {props.batch.plans.map((row) => {
              const key = `${row.host}/${row.account}`;
              const status = props.submitted
                ? batchJobTone(jobs.get(key), row.blocked, finished)
                : row.blocked
                  ? { text: '不可执行', tone: 'danger' as const }
                  : { text: '就绪', tone: 'ok' as const };
              return (
                <tr key={key}>
                  <td><strong>{row.host}</strong></td>
                  <td><code>{row.account}</code></td>
                  <td>
                    <Pill text={status.text} tone={status.tone} />
                    {row.plan?.blocked_reasons?.map((reason) => (
                      <span className="cell-note" key={reason}>{reason}</span>
                    ))}
                  </td>
                  <td>
                    {row.plan ? (
                      <details>
                        <summary>{row.plan.steps.length} 步</summary>
                        {row.plan.steps.map((step) => (
                          <p key={step.id} className="small" style={{ margin: '4px 0' }}>
                            {step.title}{' '}
                            {step.skipped_reason
                              ? <span className="muted">（跳过：{step.skipped_reason}）</span>
                              : <code className="step-code">{step.command}</code>}
                          </p>
                        ))}
                      </details>
                    ) : '—'}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export interface MemberProvisionDialogProps {
  member: MemberRow;
  initialHosts?: AccessHostOption[];
  initialWriteEnabled?: boolean;
  onClose: () => void;
  onChanged: (message: string) => void;
}

export function MemberProvisionDialog(props: MemberProvisionDialogProps): React.JSX.Element {
  const [hosts, setHosts] = useState<AccessHostOption[] | null>(props.initialHosts ?? null);
  const [writeEnabled, setWriteEnabled] = useState<boolean>(props.initialWriteEnabled ?? false);
  const [member, setMember] = useState<MemberRow>(props.member);
  const [selected, setSelected] = useState<string[]>([]);
  const [account, setAccount] = useState<string>(() =>
    suggestLinuxAccount([props.member.login_username, ...(props.member.usernames ?? [])]),
  );
  const [password, setPassword] = useState<string>(() => generateStrongPassword(16));
  const [withDocker, setWithDocker] = useState(true);
  const [withData, setWithData] = useState(true);
  const [batch, setBatch] = useState<BulkPlanBatch | null>(null);
  const [progress, setProgress] = useState<BulkProgress | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [polling, setPolling] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [credential, setCredential] = useState<OnboardingCredential | null>(null);
  const [fleet, setFleet] = useState<UsersResponse | null>(null);
  const [singleOp, setSingleOp] = useState<{ host: string; account: string; operation: UserOperation } | null>(null);

  function loadOptions(): void {
    fetchJson<AccessOptionsResponse>('/api/access/options')
      .then((payload) => {
        setHosts(payload.hosts);
        setWriteEnabled(payload.write_enabled === true);
        const fresh = payload.members.find((item) => item.id === props.member.id);
        if (fresh) setMember(fresh);
      })
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : '读取主机列表失败'));
  }

  useEffect(() => {
    loadOptions();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.member.id]);

  useEffect(() => {
    if (!batch || !polling) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const url = '/api/users/bulk/status?batch_id=' + encodeURIComponent(batch.batch_id);
    async function read(): Promise<void> {
      try {
        const next = await fetchJson<BulkProgress>(url);
        if (stopped) return;
        setProgress(next);
        if (next.finished_at || !next.started_at) {
          setPolling(false);
          if (next.succeeded > 0) {
            const okHosts = next.items
              .filter((item) => item.job?.ok === true)
              .map((item) => item.host);
            setCredential({
              title: `已为 ${member.display_name} 开通 ${okHosts.length} 台服务器账号`,
              displayName: member.display_name,
              loginUsername: member.login_username ?? undefined,
              serverAccount: account.trim(),
              serverPassword: password,
              hosts: okHosts,
            });
            loadOptions();
            props.onChanged(`已为 ${member.display_name} 在 ${okHosts.join('、')} 开通服务器账号`);
          }
        } else {
          timer = setTimeout(() => void read(), 1200);
        }
      } catch (cause) {
        if (!stopped) {
          setError(cause instanceof Error ? cause.message : '读取开通进度失败');
          setPolling(false);
        }
      }
    }
    void read();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [batch, polling]);

  const existingByHost = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of member.linked_hosts ?? []) {
      map.set(item.host_name, item.username);
    }
    return map;
  }, [member.linked_hosts]);

  const accountIssue = validateLinuxAccountName(account);
  const passwordIssue = validateLinuxPassword(password);
  const canPlan = !busy && selected.length > 0 && accountIssue === null && passwordIssue === null;
  const runnableCount = batch ? batch.plans.filter((item) => !item.blocked).length : 0;

  async function buildPlan(): Promise<void> {
    setError('');
    setBusy(true);
    setCredential(null);
    try {
      const cleanAccount = account.trim();
      const overrides: Record<string, string> = {};
      for (const h of selected) overrides[`${member.id}:${h}`] = cleanAccount;
      const plan = await postJson<BulkPlanBatch>('/api/users/bulk/plan', {
        operation: 'create',
        host_names: selected,
        member_ids: [member.id],
        password,
        with_docker: withDocker,
        with_data: withData,
        username_overrides: overrides,
      });
      setBatch(plan);
      setProgress(null);
      setSubmitted(false);
    } catch (cause) {
      if (cause instanceof ApiRequestError) {
        const skipped = (cause.payload as { skipped?: BulkPlanSkipped[] } | null)?.skipped;
        const detail = Array.isArray(skipped) && skipped.length > 0
          ? `（${skipped.map((s) => `${s.host ?? ''}: ${s.reason}`).join('；')}）`
          : '';
        setError(`${cause.message}${detail}`);
      } else {
        setError(cause instanceof Error ? cause.message : '生成开通计划失败');
      }
    } finally {
      setBusy(false);
    }
  }

  async function runBatch(): Promise<void> {
    if (!batch || submitted || runnableCount === 0) return;
    setBusy(true);
    setSubmitted(true);
    setError('');
    try {
      await postJson('/api/users/bulk/execute', { batch_id: batch.batch_id });
      setPolling(true);
    } catch (cause) {
      setSubmitted(false);
      setError(cause instanceof Error ? cause.message : '启动开通任务失败');
    } finally {
      setBusy(false);
    }
  }

  function openSingleManage(host: string, existingAccount: string, operation: UserOperation): void {
    if (!fleet) {
      fetchJson<UsersResponse>('/api/users')
        .then(setFleet)
        .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : '读取主机清单失败'));
    }
    setSingleOp({ host, account: existingAccount, operation });
  }

  const finished = Boolean(progress?.finished_at);

  return (
    <div className="modal-backdrop" role="dialog" aria-label={`服务器账号 · ${member.display_name}`}>
      <div className="modal modal-wide">
        <div className="modal-head">
          <div>
            <h2>服务器账号管理 · {member.display_name}</h2>
            <p className="modal-sub">
              {member.login_username ? `平台账号：${member.login_username} · ` : ''}
              已绑定 {existingByHost.size} 台主机，可随时为该成员批量开通新主机或维护已有账号。
            </p>
          </div>
          <button type="button" className="btn-link" disabled={polling} onClick={props.onClose}>关闭</button>
        </div>

        {credential ? (
          <CredentialBanner credential={credential} onDismiss={() => setCredential(null)} />
        ) : null}

        {(member.linked_hosts ?? []).length > 0 ? (
          <div className="provision-section">
            <div className="dialog-subtitle">已开通主机（{(member.linked_hosts ?? []).length}）</div>
            <div className="provision-existing-list">
              {(member.linked_hosts ?? []).map((item) => (
                <div className="provision-existing-row" key={`${item.host_name}/${item.username}`}>
                  <div className="provision-existing-meta">
                    <strong>{item.host_name}</strong>
                    <code>{item.username}</code>
                    <Pill text={item.status === 'confirmed' ? '已确认' : '自动匹配'} tone="ok" />
                  </div>
                  <div className="cell-actions">
                    <button type="button" className="btn-link" onClick={() => openSingleManage(item.host_name, item.username, 'reset')}>重置密码</button>
                    <button type="button" className="btn-link" onClick={() => openSingleManage(item.host_name, item.username, 'docker')}>加 docker</button>
                    <button type="button" className="btn-link" onClick={() => openSingleManage(item.host_name, item.username, 'data')}>建 /data</button>
                    <button type="button" className="btn-link btn-link-danger" onClick={() => openSingleManage(item.host_name, item.username, 'disable')}>停用</button>
                    <button type="button" className="btn-link" onClick={() => openSingleManage(item.host_name, item.username, 'enable')}>恢复</button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        <div className="provision-section">
          <div className="dialog-subtitle">开通新服务器账号</div>
          {hosts === null ? (
            <Loading text="正在读取主机列表…" />
          ) : batch ? (
            <>
              <BatchExecutionTable batch={batch} progress={progress} submitted={submitted} />
              {error ? <ErrorBanner message={error} /> : null}
              <div className="modal-actions">
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={busy || polling}
                  onClick={() => {
                    setBatch(null);
                    setProgress(null);
                    setSubmitted(false);
                    setSelected([]);
                    setError('');
                  }}
                >
                  {finished ? '继续开通其他主机' : '返回重新选择'}
                </button>
                {!submitted ? (
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={busy || runnableCount === 0}
                    onClick={() => void runBatch()}
                  >
                    确认开通 {runnableCount} 台主机
                  </button>
                ) : null}
                {finished ? (
                  <button type="button" className="btn-primary" onClick={props.onClose}>完成</button>
                ) : null}
              </div>
            </>
          ) : (
            <div className="admin-stack">
              <ProvisionHostGrid
                hosts={hosts}
                writeEnabled={writeEnabled}
                selected={selected}
                onChange={setSelected}
                existingByHost={existingByHost}
                disabled={busy}
              />
              <div className="form-grid">
                <label className="field">
                  <span>服务器 Linux 账号名</span>
                  <input
                    className="text-input"
                    value={account}
                    placeholder="如 zhangsan（仅小写字母/数字/_/-）"
                    spellCheck={false}
                    onChange={(event) => setAccount(event.target.value)}
                  />
                  {account && accountIssue ? <span className="pwd-hint is-error">{accountIssue}</span> : null}
                </label>
                <label className="field">
                  <span>服务器初始密码（≥12 位 ASCII）</span>
                  <PasswordInput
                    value={password}
                    onChange={setPassword}
                    mode="linux"
                    disabled={busy}
                    ariaLabel="服务器初始密码"
                  />
                </label>
              </div>
              <div className="page-actions">
                <label className="check-inline">
                  <input type="checkbox" checked={withDocker} onChange={(e) => setWithDocker(e.target.checked)} />
                  同时加入 docker 组
                </label>
                <label className="check-inline">
                  <input type="checkbox" checked={withData} onChange={(e) => setWithData(e.target.checked)} />
                  同时创建 /data 目录
                </label>
              </div>
              {error ? <ErrorBanner message={error} /> : null}
              <div className="modal-actions">
                <button type="button" className="btn-secondary" disabled={busy} onClick={props.onClose}>取消</button>
                <button type="button" className="btn-primary" disabled={!canPlan} onClick={() => void buildPlan()}>
                  预览开通计划{selected.length > 0 ? `（${selected.length} 台）` : ''}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {singleOp ? (
        fleet ? (
          <AccountAdminDialog
            hosts={fleet.hosts ?? []}
            writeEnabled={fleet.write_enabled === true}
            initialHost={singleOp.host}
            initialAccount={singleOp.account}
            initialOperation={singleOp.operation}
            onClose={() => setSingleOp(null)}
            onDone={(message) => {
              props.onChanged(message);
              loadOptions();
            }}
          />
        ) : (
          <div className="modal-backdrop" role="dialog">
            <div className="modal">
              <div className="modal-head"><h2>{singleOp.host} / {singleOp.account}</h2></div>
              <Loading text="正在读取主机信息…" />
              <div className="modal-actions">
                <button type="button" className="btn-secondary" onClick={() => setSingleOp(null)}>取消</button>
              </div>
            </div>
          </div>
        )
      ) : null}
    </div>
  );
}
