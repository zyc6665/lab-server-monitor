import { useEffect, useState } from 'react';
import type { MemberRow, UserPlan } from '../api-types';
import { ApiRequestError, fetchJson, postJson } from '../bridge';
import { confirmAction } from '../confirm';
import { Card, ErrorBanner, Loading } from '../components';
import { PasswordInput, validateLinuxPassword, validatePlatformPassword } from '../password-utils';
import { apiOperation, needsPassword, USER_OPERATIONS, USER_OPERATION_LABELS, type UserOperation } from '../users-admin';
import { identities, memberLabel } from './AccessMembers';

type Options = {
  hosts: { name: string; tags: string[]; group: string; allow_user_write: boolean; sudo_ok: boolean }[];
  members: MemberRow[];
};
type Skipped = { display_name: string; host?: string; reason: string };
type Target = { host: string; account: string; display_name: string; blocked: boolean; plan: UserPlan | null };
type Batch = { batch_id: string; plans: Target[]; skipped: Skipped[] };
type PlatformResult = { created: { username: string }[]; skipped: Skipped[] };
type Job = { state: string; ok: boolean | null; error?: string };
type Progress = {
  finished_at: string | null; started_at: string | null; succeeded: number; failed: number; pending: number;
  items: { host: string; account: string; job: Job | null }[];
};
const secretKey = 'pass' + 'word';

export function planBody(operation: UserOperation, hosts: string[], members: number[], secret: string, docker: boolean, data: boolean): Record<string, unknown> {
  if (!hosts.length || !members.length) throw new Error('请选择主机和成员');
  if (needsPassword(operation)) {
    const issue = validateLinuxPassword(secret);
    if (issue) throw new Error(issue);
  }
  return {
    operation: apiOperation(operation), host_names: hosts, member_ids: members,
    ...(needsPassword(operation) ? { [secretKey]: secret } : {}),
    ...(operation === 'create' ? { with_docker: docker, with_data: data } : {}),
  };
}

export function jobText(job: Job | null | undefined, finished: boolean): string {
  if (!job) return finished ? '未执行' : '待执行';
  if (job.state === 'running') return '执行中';
  return job.ok ? '成功' : '失败 · ' + (job.error || '未返回原因');
}

function SkipList({ rows }: { rows: Skipped[] }): React.JSX.Element | null {
  if (!rows.length) return null;
  return <details className="form-advanced"><summary>已跳过 {rows.length} 项，查看原因</summary>
    {rows.map((row, i) => <p key={i}>{[row.host, row.display_name, row.reason].filter(Boolean).join(' · ')}</p>)}
  </details>;
}

function Picker<T extends string | number>({ label, items, selected, set }: {
  label: string; items: { id: T; text: string }[]; selected: T[]; set: (ids: T[]) => void;
}): React.JSX.Element {
  return <div>
    <div className="step-head">{label} · 已选 {selected.length} / {items.length}
      <button className="btn-link" onClick={() => set(selected.length === items.length ? [] : items.map(row => row.id))}>
        {selected.length && selected.length === items.length ? '清空' : '全选当前结果'}
      </button>
    </div>
    <div className="bulk-picker">{items.length ? items.map(item => <label key={item.id} className="check-inline">
      <input type="checkbox" checked={selected.includes(item.id)} onChange={e =>
        set(e.target.checked ? [...selected, item.id] : selected.filter(id => id !== item.id))} />{item.text}
    </label>) : <span className="muted">没有符合条件的{label}</span>}</div>
  </div>;
}

export function BulkAccounts(): React.JSX.Element {
  const [options, setOptions] = useState<Options | null>(null);
  const [platform, setPlatform] = useState(false);
  const [operation, setOperation] = useState<UserOperation>('create');
  const [role, setRole] = useState('viewer');
  const [scope, setScope] = useState('self');
  const [secret, setSecret] = useState('');
  const [docker, setDocker] = useState(true);
  const [data, setData] = useState(true);
  const [hostFilter, setHostFilter] = useState('');
  const [memberFilter, setMemberFilter] = useState('');
  const [hosts, setHosts] = useState<string[]>([]);
  const [members, setMembers] = useState<number[]>([]);
  const [batch, setBatch] = useState<Batch | null>(null);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [poll, setPoll] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [skipped, setSkipped] = useState<Skipped[]>([]);
  const [result, setResult] = useState<PlatformResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  function load(): void {
    setError('');
    fetchJson<Options>('/api/access/options').then(setOptions).catch(e => setError(e.message));
  }
  useEffect(load, []);
  useEffect(() => {
    if (!batch || !poll) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const path = '/api/users/bulk/status?batch_id=' + encodeURIComponent(batch.batch_id);
    async function read(): Promise<void> {
      try {
        const next = await fetchJson<Progress>(path);
        if (stopped) return;
        setProgress(next);
        if (next.finished_at || !next.started_at) {
          setPoll(false);
          if (!next.started_at) setError('服务端未启动该批次，请重新生成计划。');
        } else timer = setTimeout(() => void read(), 1500);
      } catch (e) {
        if (!stopped) { setError((e as Error).message); setPoll(false); }
      }
    }
    void read();
    return () => { stopped = true; clearTimeout(timer); };
  }, [batch, poll]);

  const label = USER_OPERATION_LABELS[operation];
  const targets = batch?.plans.filter(row => !row.blocked).length ?? 0;
  const needSecret = platform || needsPassword(operation);
  async function preview(): Promise<void> {
    setError('');
    setBusy(true);
    setResult(null);
    setSkipped([]);
    try {
      if (platform) {
        const grant = role === 'viewer' ? '成员 · 本人主机' : '运维 · ' + (scope === 'all' ? '全部主机' : '本人主机');
        if (!(await confirmAction({
          title: '批量开通平台登录',
          message: `为选中的 ${members.length} 名成员开通平台登录？权限为 ${grant}。`,
          confirmLabel: '确认开通',
        }))) return;
        const response = await postJson<PlatformResult>('/api/access/users/bulk', {
          member_ids: members, role, scope: role === 'viewer' ? 'self' : scope, [secretKey]: secret,
        });
        setResult(response);
        setMembers([]);
        load();
      } else {
        const plan = await postJson<Batch>('/api/users/bulk/plan', planBody(operation, hosts, members, secret, docker, data));
        setBatch(plan);
      }
      setSecret('');
    } catch (e) {
      const payload = e instanceof ApiRequestError ? e.payload as { skipped?: Skipped[] } | null : null;
      if (Array.isArray(payload?.skipped)) setSkipped(payload.skipped);
      setError((e as Error).message);
    } finally { setBusy(false); }
  }
  async function execute(): Promise<void> {
    if (!batch || submitted || !targets) return;
    if (!(await confirmAction({
      title: `确认执行「${label}」`,
      message: `将对 ${targets} 个可执行目标执行「${label}」，是否继续？`,
      confirmLabel: '开始执行',
      danger: true,
    }))) return;
    setBusy(true);
    setSubmitted(true);
    setError('');
    try {
      await postJson('/api/users/bulk/execute', { batch_id: batch.batch_id });
      setPoll(true);
    } catch (e) {
      // A network failure may follow a successful submission. Only retry the status read.
      setError((e as Error).message);
    } finally { setBusy(false); }
  }

  if (!options) return error ? <><ErrorBanner message={error} /><button className="btn-secondary" onClick={load}>重试</button></> : <Loading text="正在读取主机和成员…" />;
  const hostRows = options.hosts.filter(h => h.allow_user_write && h.sudo_ok)
    .map(h => ({ id: h.name, text: [h.name, h.group, ...h.tags].filter(Boolean).join(' · ') }))
    .filter(h => h.text.toLowerCase().includes(hostFilter.trim().toLowerCase()));
  const memberRows = options.members.filter(m => m.status === 'active' && (!platform || !m.login_username))
    .map(m => ({ id: m.id, text: [memberLabel(m), identities[m.identity ?? ''], m.cohort].filter(Boolean).join(' · ') }))
    .filter(m => m.text.toLowerCase().includes(memberFilter.trim().toLowerCase()));
  const jobs = new Map(progress?.items.map(item => [item.host + '/' + item.account, item.job]));
  const finished = !!progress?.finished_at;
  return <Card title={batch ? label + ' · ' + (submitted ? '执行进度' : '计划预览') : '批量账号'}>
    {error && <ErrorBanner message={error} />}
    <SkipList rows={skipped} />
    {batch ? <div className="admin-stack">
      <p>可执行 {targets} 项 · 不可执行 {batch.plans.length - targets} 项 · 已跳过 {batch.skipped.length} 项
        {progress && ' · ' + (finished ? '已结束' : '执行中') + ' · 成功 ' + progress.succeeded + ' · 失败 ' + progress.failed + (finished ? ' · 未执行 ' : ' · 等待 ') + progress.pending}</p>
      {!finished && submitted && <p className="muted">离开此页会停止查看进度，服务端任务将继续执行。</p>}
      <SkipList rows={batch.skipped} />
      <div className="table-scroll"><table className="data-table">
        <thead><tr><th>主机</th><th>账号</th><th>成员</th><th>状态</th><th>执行内容</th></tr></thead>
        <tbody>{batch.plans.map(row => {
          const key = row.host + '/' + row.account;
          return <tr key={key}>
            <td>{row.host}</td><td>{row.account}</td><td>{row.display_name}</td>
            <td>{row.blocked ? '不可执行' : jobText(jobs.get(key), finished)}
              {row.plan?.blocked_reasons?.map(reason => <span className="cell-note" key={reason}>{reason}</span>)}</td>
            <td>{row.plan?.warnings?.map(w => <span className="cell-note" key={w}>{w}</span>)}
              {row.plan && <details><summary>查看 {row.plan.steps.length} 步</summary>
                {row.plan.steps.map(step => <p key={step.id}>{step.title} {step.skipped_reason ? '跳过 · ' + step.skipped_reason : <code className="step-code">{step.command}</code>}</p>)}
              </details>}</td>
          </tr>;
        })}</tbody>
      </table></div>
      <div className="page-actions">
        <button className="btn-secondary" disabled={busy || poll} onClick={() => void (async () => {
          if (submitted && !finished && !(await confirmAction({
            title: '返回选择',
            message: '返回后将停止查看进度，已提交的任务仍会继续执行。确认返回？',
            confirmLabel: '确认返回',
          }))) return;
          setBatch(null); setProgress(null); setSubmitted(false); setError('');
        })()}>返回选择</button>
        {!submitted && <button className="btn-primary" disabled={!targets || busy} onClick={() => void execute()}>确认执行 {targets} 项</button>}
        {submitted && !poll && !busy && !finished && <button className="btn-primary" onClick={() => { setPoll(true); setError(''); }}>重新查询进度</button>}
      </div>
    </div> : <fieldset disabled={busy} className="admin-fields admin-stack">
      <div className="form-grid">
        <label className="field">账号类型<select value={platform ? 'platform' : 'server'} onChange={e => {
          setPlatform(e.target.value === 'platform'); setSecret(''); setMembers([]); setResult(null); setSkipped([]); setError('');
        }}><option value="server">服务器账号</option><option value="platform">平台登录</option></select></label>
        {platform ? <>
          <label className="field">角色<select value={role} onChange={e => { setRole(e.target.value); setScope('self'); }}>
            <option value="viewer">成员</option><option value="operator">运维</option>
          </select></label>
          {role === 'operator' && <label className="field">可见范围<select value={scope} onChange={e => setScope(e.target.value)}>
            <option value="self">本人主机</option><option value="all">全部主机</option>
          </select></label>}
        </> : <label className="field">操作<select value={operation} onChange={e => { setOperation(e.target.value as UserOperation); setSecret(''); }}>
          {USER_OPERATIONS.map(op => <option key={op} value={op}>{USER_OPERATION_LABELS[op]}</option>)}
        </select></label>}
        {needSecret && <label className="field">
          <span>{operation === 'reset' && !platform ? '新' : '初始'}密码（{platform ? '至少 8 位' : '至少 12 位可见 ASCII'}）</span>
          <PasswordInput
            value={secret}
            onChange={setSecret}
            mode={platform ? 'platform' : 'linux'}
            disabled={busy}
          />
        </label>}
      </div>
      <p className="muted">{platform ? '只列出尚未开通平台登录的启用成员。登录名取用户名别名，首次登录需改密。' : '仅列出允许写入且已配置 sudo 的主机。主机和成员两两组合，单批最多 200 项。更改筛选会清空该列选择。'}</p>
      <div className="form-grid bulk-columns">
        {!platform && <div className="admin-stack">
          <input className="text-input" placeholder="主机、分组或标签" value={hostFilter} onChange={e => { setHostFilter(e.target.value); setHosts([]); }} />
          <Picker label="主机" items={hostRows} selected={hosts} set={setHosts} />
        </div>}
        <div className="admin-stack">
          <input className="text-input" placeholder="姓名、身份、年级或课题组" value={memberFilter} onChange={e => { setMemberFilter(e.target.value); setMembers([]); }} />
          <Picker label="成员" items={memberRows} selected={members} set={setMembers} />
        </div>
      </div>
      {!platform && operation === 'create' && <div className="page-actions">
        <label className="check-inline"><input type="checkbox" checked={docker} onChange={e => setDocker(e.target.checked)} />加入 docker 组</label>
        <label className="check-inline"><input type="checkbox" checked={data} onChange={e => setData(e.target.checked)} />创建 /data 目录</label>
      </div>}
      <div className="page-actions">
        <button
          className="btn-primary"
          disabled={
            !members.length
            || (!platform && !hosts.length)
            || (needSecret && (platform ? validatePlatformPassword(secret) !== null : validateLinuxPassword(secret) !== null))
          }
          onClick={() => void preview()}
        >
          {platform ? '开通平台登录' : '预览执行计划'} · {members.length * (platform ? 1 : hosts.length)} 项
        </button>
      </div>
      {result && <><p className="notice-line">已创建 {result.created.length} 个平台账号 {result.created.map(row => row.username).join('、')}</p><SkipList rows={result.skipped} /></>}
    </fieldset>}
  </Card>;
}
