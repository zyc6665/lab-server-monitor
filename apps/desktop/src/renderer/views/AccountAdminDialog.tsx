/**
 * Account provisioning dialog: pick an operation, preview the server-built
 * plan, type the account name to confirm, then poll the background job.
 *
 * The plan is built server-side (`POST /api/users/plan`) so the dialog never
 * invents commands; `POST /api/users/execute` re-checks the host gates and the
 * confirmation fields.
 */
import { useEffect, useRef, useState } from 'react';
import type { UserHostRow, UserJob, UserPlan } from '../api-types';
import { errorMessage, fetchJson, postJson } from '../bridge';
import { Pill } from '../components';
import { PasswordInput, validateLinuxPassword } from '../password-utils';
import {
  allowsExtras,
  apiOperation,
  confirmMatches,
  hostWritable,
  jobLabel,
  needsPassword,
  operationHint,
  planStepSkipped,
  USER_OPERATION_LABELS,
  USER_OPERATIONS,
  type UserOperation,
} from '../users-admin';

export interface AccountAdminDialogProps {
  hosts: UserHostRow[];
  writeEnabled: boolean;
  initialHost?: string;
  initialAccount?: string;
  initialOperation?: UserOperation;
  onClose(): void;
  onDone(message: string): void;
}

function messageOf(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  const message = errorMessage(cause);
  return message ?? '请求失败';
}

export function AccountAdminDialog(props: AccountAdminDialogProps): React.JSX.Element {
  const writable = props.hosts.filter((host) => hostWritable(host, props.writeEnabled));
  const [host, setHost] = useState(
    props.initialHost ?? writable[0]?.name ?? props.hosts[0]?.name ?? '',
  );
  const [operation, setOperation] = useState<UserOperation>(props.initialOperation ?? 'create');
  const [account, setAccount] = useState(props.initialAccount ?? '');
  const [newPassword, setPassword] = useState('');
  const [withDocker, setWithDocker] = useState(true);
  const [withData, setWithData] = useState(true);
  const [extraOpen, setExtraOpen] = useState(false);
  const [plan, setPlan] = useState<UserPlan | null>(null);
  const [typed, setTyped] = useState('');
  const [jobId, setJobId] = useState('');
  const [job, setJob] = useState<UserJob | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const notified = useRef(false);

  const hostRow = props.hosts.find((item) => item.name === host) ?? null;
  const canWriteHere = hostWritable(hostRow, props.writeEnabled);
  const showPassword = needsPassword(operation);
  const showExtras = allowsExtras(operation);
  const extrasOn = (withDocker ? 1 : 0) + (withData ? 1 : 0);

  function resetPlan(): void {
    setPlan(null);
    setTyped('');
    setJobId('');
    setJob(null);
    setError(null);
    notified.current = false;
  }

  useEffect(() => {
    if (jobId === '') return undefined;
    let stopped = false;
    const timer = setInterval(() => {
      void (async () => {
        try {
          const next = await fetchJson<UserJob>(
            `/api/users/execute/status?job_id=${encodeURIComponent(jobId)}`,
          );
          if (stopped) return;
          setJob(next);
          if (next.state !== 'running' && !notified.current) {
            notified.current = true;
            const label = USER_OPERATION_LABELS[operation];
            props.onDone(
              next.ok === true
                ? `${label}已完成：${next.host} / ${next.account}`
                : `${label}执行失败：${next.error ?? '未知原因'}`,
            );
          }
        } catch (cause) {
          if (!stopped) setError(messageOf(cause));
        }
      })();
    }, 1500);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobId]);

  async function preview(): Promise<void> {
    setBusy(true);
    setError(null);
    setJob(null);
    setJobId('');
    try {
      const body: Record<string, unknown> = { host, operation: apiOperation(operation), account: account.trim() };
      if (showPassword && newPassword !== '') body['password'] = newPassword;
      if (showExtras) {
        body['with_docker'] = withDocker;
        body['with_data'] = withData;
      }
      const result = await postJson<{ ok?: boolean; plan?: UserPlan }>('/api/users/plan', body);
      if (!result.plan) throw new Error('服务端没有返回执行计划');
      setPlan(result.plan);
      setTyped('');
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }

  async function execute(): Promise<void> {
    if (!plan) return;
    setBusy(true);
    setError(null);
    try {
      const result = await postJson<{ ok?: boolean; job_id?: string }>('/api/users/execute', {
        plan_hash: plan.plan_hash,
        confirm_host: plan.host,
        confirm_account: typed.trim(),
      });
      if (!result.job_id) throw new Error('服务端没有返回任务编号');
      setJobId(result.job_id);
      setJob({ id: result.job_id, host: plan.host, account: plan.account, operation: plan.operation, state: 'running' });
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  }

  const passwordIssue = showPassword && newPassword ? validateLinuxPassword(newPassword) : null;
  const canPreview = host !== '' && account.trim() !== '' && canWriteHere && !busy && passwordIssue === null && (!showPassword || newPassword !== '');
  const canExecute = plan !== null && !plan.blocked && confirmMatches(plan, typed) && !busy && job === null;

  return (
    <div className="modal-backdrop" role="dialog" aria-label="账号操作">
      <div className="modal modal-wide">
        <div className="modal-head">
          <div>
            <h2>账号操作</h2>
            <p className="modal-sub">
              {host === '' ? '选择主机' : `目标主机：${host}${hostRow?.address ? `（${hostRow.address}）` : ''}`}
            </p>
          </div>
          <button type="button" className="btn-link" onClick={props.onClose}>关闭</button>
        </div>

        {!props.writeEnabled ? (
          <p className="plan-blocked">账号写操作总开关未开启，请在「设置 → 高级设置 → 账号监控」中开启。</p>
        ) : null}
        {props.writeEnabled && !canWriteHere ? (
          <p className="plan-blocked">
            {host === ''
              ? '还没有可写操作的主机。'
              : '这台主机没有开启「允许账号写操作」，或还没有配置 sudo 密码。'}
          </p>
        ) : null}

        <p className="settings-note">{operationHint(operation)}</p>

        <div className="form-grid">
          <label className="field">
            <span>主机</span>
            <select value={host} onChange={(event) => { setHost(event.target.value); resetPlan(); }}>
              <option value="">选择主机…</option>
              {props.hosts.map((item) => (
                <option key={item.name} value={item.name}>
                  {item.name}
                  {hostWritable(item, props.writeEnabled) ? '' : '（不可写）'}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>操作</span>
            <select
              value={operation}
              onChange={(event) => {
                setOperation(event.target.value as UserOperation);
                setExtraOpen(false);
                resetPlan();
              }}
            >
              {USER_OPERATIONS.map((item) => (
                <option key={item} value={item}>{USER_OPERATION_LABELS[item]}</option>
              ))}
            </select>
          </label>
          <label className="field">
            <span>账号名</span>
            <input
              type="text"
              value={account}
              placeholder="例如 zhangsan"
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => { setAccount(event.target.value); resetPlan(); }}
            />
          </label>
          {showPassword ? (
            <label className="field">
              <span>{operation === 'reset' ? '新密码（≥12 位可见 ASCII，可点右侧随机生成并复制）' : '初始密码（≥12 位可见 ASCII，可点右侧随机生成并复制）'}</span>
              <PasswordInput
                value={newPassword}
                onChange={(next) => { setPassword(next); resetPlan(); }}
                mode="linux"
                disabled={busy}
                ariaLabel={operation === 'reset' ? '新密码' : '初始密码'}
              />
            </label>
          ) : null}
        </div>

        {showExtras ? (
          <details className="form-advanced" open={extraOpen} onToggle={(event) => setExtraOpen((event.target as HTMLDetailsElement).open)}>
            <summary>
              更多选项（可选）
              <span className="advanced-count">{extrasOn} 项已启用</span>
            </summary>
            <div className="plan-checks">
              <label>
                <input
                  type="checkbox"
                  checked={withDocker}
                  onChange={(event) => { setWithDocker(event.target.checked); resetPlan(); }}
                />
                同时加入 docker 组
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={withData}
                  onChange={(event) => { setWithData(event.target.checked); resetPlan(); }}
                />
                同时创建 /data 目录
              </label>
            </div>
            <p className="settings-note">只在「新建账号」时生效；取消勾选就只建账号本身。</p>
          </details>
        ) : null}

        <div className="modal-actions">
          <button type="button" className="btn-secondary" disabled={!canPreview} onClick={() => void preview()}>
            预览执行计划
          </button>
          {busy ? <Pill text="处理中" tone="warn" /> : null}
        </div>

        {error ? <p className="plan-error">{error}</p> : null}

        {plan ? (
          <>
            <div className="dialog-subtitle">
              {plan.operation_label ?? USER_OPERATION_LABELS[plan.operation as UserOperation] ?? plan.operation}
              {' · '}{plan.account}
              {plan.expires_at ? <span className="cell-note">计划 {plan.expires_at} 前有效</span> : null}
            </div>

            {plan.blocked && (plan.blocked_reasons ?? []).length > 0 ? (
              <div className="plan-blocked">
                <strong>这个计划不能执行：</strong>
                <ul>
                  {(plan.blocked_reasons ?? []).map((reason) => <li key={reason}>{reason}</li>)}
                </ul>
              </div>
            ) : null}

            <ul className="step-list">
              {plan.steps.map((step) => (
                <li key={step.id} className={planStepSkipped(step) ? 'is-skipped' : undefined}>
                  <div className="step-head">
                    {step.title || step.id}
                    {step.elevated ? <Pill text="root" tone="muted" /> : null}
                    {planStepSkipped(step) ? <Pill text="已跳过" tone="muted" /> : null}
                  </div>
                  <code className="step-code">{step.command}</code>
                  {step.skipped_reason ? <span className="cell-note">{step.skipped_reason}</span> : null}
                  {step.stdin_label ? <span className="cell-note">{step.stdin_label}</span> : null}
                </li>
              ))}
            </ul>

            {(plan.warnings ?? []).length > 0 ? (
              <ul className="plan-warnings">
                {(plan.warnings ?? []).map((warning) => <li key={warning}>{warning}</li>)}
              </ul>
            ) : null}

            {job === null && !plan.blocked ? (
              <div className="plan-confirm">
                <p className="settings-note">
                  即将在 <strong>{plan.host}（{plan.account}）</strong> 上执行上面的命令。请输入账号名确认：
                </p>
                <input
                  type="text"
                  value={typed}
                  placeholder={plan.account}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => setTyped(event.target.value)}
                />
                <button type="button" className="btn-danger" disabled={!canExecute} onClick={() => void execute()}>
                  确认执行
                </button>
              </div>
            ) : null}

            {plan.rollback_hint ? <p className="settings-note">{plan.rollback_hint}</p> : null}
            <p className="settings-note">彻底删除账号需要人工在主机上执行 sudo userdel -r {plan.account}；客户端只提供停用。</p>
          </>
        ) : null}

        {job ? (
          <div className={job.state === 'running' ? 'plan-job' : job.ok === true ? 'plan-job is-ok' : 'plan-job is-error'}>
            <div className="step-head">
              执行结果 <Pill text={jobLabel(job.state)} tone={job.state === 'running' ? 'warn' : job.ok === true ? 'ok' : 'danger'} />
            </div>
            {job.state === 'running' ? (
              <p className="settings-note">已提交到服务端，正在 {job.host} / {job.account} 上执行…</p>
            ) : (
              <p className="settings-note">
                {job.ok === true
                  ? `已在 ${job.host} / ${job.account} 上完成${job.operation === 'create' ? '，账号清单稍后会自动刷新' : ''}。`
                  : `执行失败：${job.error ?? '未知原因'}`}
              </p>
            )}
            {job.started_at ? (
              <span className="cell-note">开始 {job.started_at}{job.finished_at ? ` · 结束 ${job.finished_at}` : ''}</span>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
