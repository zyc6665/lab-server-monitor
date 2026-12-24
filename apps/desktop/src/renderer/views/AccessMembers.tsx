import { useEffect, useState } from 'react';
import type { MemberRow } from '../api-types';
import { fetchJson, postJson, sendJson } from '../bridge';
import { confirmAction } from '../confirm';
import { Card, EmptyRow, ErrorBanner, Loading, Pill } from '../components';

export const identities: Record<string, string> = { student: '学生', teacher: '教师', external: '外部人员', other: '其他' };
const aliasTypes: Record<string, string> = { username: '用户名', email: '邮箱', student_id: '学号', other: '其他' };
const fields = { display_name: '姓名', email: '邮箱', research_group: '课题组', student_id: '学号', cohort: '年级', note: '备注' };
type Profile = Pick<MemberRow, keyof typeof fields | 'identity'>;
type Alias = { id: number; kind: string; value: string };

export function memberLabel(row: MemberRow): string {
  const login = row.login_username || row.usernames?.[0] || row.student_id;
  return [row.display_name, login, row.research_group, '#' + row.id].filter(Boolean).join(' · ');
}

export function profilePayload(profile: Profile): Profile {
  return {
    display_name: profile.display_name.trim(), identity: profile.identity || null,
    email: profile.email?.trim() || null, research_group: profile.research_group?.trim() || null,
    student_id: profile.student_id?.trim() || null, cohort: profile.cohort?.trim() || null,
    note: profile.note?.trim() || null,
  };
}

export function MembersTab({ onNotice }: { onNotice: (value: string) => void }): React.JSX.Element {
  const [rows, setRows] = useState<MemberRow[] | null>(null);
  const [editor, setEditor] = useState<MemberRow | 'new' | null>(null);
  const [aliases, setAliases] = useState<MemberRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const base = '/api/access/members';
  function load(): void {
    setError('');
    fetchJson<{ members: MemberRow[] }>(base).then(data => setRows(data.members)).catch(e => setError(e.message));
  }
  useEffect(load, []);
  async function change(row: MemberRow, remove = false): Promise<void> {
    const disable = row.status !== 'disabled';
    const warning = remove ? '删除档案和所有别名，并解除平台及服务器账号绑定？账号本身会保留。'
      : disable ? '停用成员将同时停用平台登录、终止会话并忽略服务器账号关联。确认继续？'
      : '恢复成员档案后仍需单独启用平台登录和账号关联。确认继续？';
    if (!(await confirmAction({
      title: remove ? '删除成员档案' : disable ? '停用实验室成员' : '恢复实验室成员',
      message: `${memberLabel(row)}\n${warning}`,
      confirmLabel: remove ? '删除档案' : disable ? '确认停用' : '确认恢复',
      danger: remove || disable,
    }))) return;
    setBusy(true);
    try {
      await sendJson(remove ? 'DELETE' : 'PATCH', base + '/' + row.id, remove ? {} : { status: disable ? 'disabled' : 'active' });
      onNotice((remove ? '已删除档案 ' : disable ? '已停用成员 ' : '已恢复成员 ') + row.display_name);
      load();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  const filtered = rows?.filter(row => [memberLabel(row), row.email, row.cohort, row.student_id, identities[row.identity ?? ''], ...(row.usernames ?? [])]
    .join(' ').toLowerCase().includes(query.trim().toLowerCase()));
  return <>
    {error && <ErrorBanner message={error} />}
    <Card title={'实验室成员 · ' + (filtered?.length ?? 0) + ' 人'} action={<div className="page-actions">
      <input className="text-input" placeholder="姓名、账号、课题组…" value={query} onChange={e => setQuery(e.target.value)} />
      <button className="btn-primary" onClick={() => setEditor('new')}>新增成员</button>
    </div>}>
      {!filtered ? error ? <button className="btn-secondary" onClick={load}>重试</button> : <Loading text="正在读取成员…" /> :
      <div className="table-scroll"><table className="data-table">
        <thead><tr><th>姓名</th><th>登录账号</th><th>服务器用户名</th><th>课题组</th><th>邮箱</th><th>状态</th><th>操作</th></tr></thead>
        <tbody>{!filtered.length ? <EmptyRow colSpan={7} text="没有符合条件的成员" /> : filtered.map(row =>
          <tr key={row.id}>
            <td>{row.display_name}<span className="cell-note">{[identities[row.identity ?? ''], row.cohort, row.student_id].filter(Boolean).join(' · ')}</span></td>
            <td>{row.login_username || '—'}</td>
            <td>{(row.usernames ?? []).filter(name => name !== row.login_username).join('、') || '—'}
              <span className="cell-note">{row.account_count ?? 0} 个主机账号已匹配</span></td>
            <td>{row.research_group || '—'}</td><td>{row.email || '—'}</td>
            <td>{row.status === 'disabled' ? <Pill text="已停用" tone="muted" /> : <Pill text="正常" tone="ok" />}</td>
            <td className="cell-actions">
              <button className="btn-link" disabled={busy} onClick={() => setEditor(row)}>编辑</button>
              <button className="btn-link" disabled={busy} onClick={() => setAliases(row)}>别名</button>
              <button className="btn-link" disabled={busy} onClick={() => void change(row)}>{row.status === 'disabled' ? '恢复' : '停用'}</button>
              <button className="btn-link btn-link-danger" disabled={busy} onClick={() => void change(row, true)}>删除档案</button>
            </td>
          </tr>)}</tbody>
      </table></div>}
    </Card>
    {editor && <ProfileDialog row={editor === 'new' ? null : editor} close={() => setEditor(null)}
      saved={message => { setEditor(null); onNotice(message); load(); }} />}
    {aliases && <AliasesDialog member={aliases} close={() => setAliases(null)} />}
  </>;
}

function ProfileDialog({ row, close, saved }: {
  row: MemberRow | null; close: () => void; saved: (message: string) => void;
}): React.JSX.Element {
  const [draft, setDraft] = useState<Profile>(row ?? {
    display_name: '', email: '', research_group: '', identity: '', student_id: '', cohort: '', note: '',
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [servers, setServers] = useState('');
  async function save(): Promise<void> {
    setBusy(true);
    try {
      const body = profilePayload(draft);
      if (row) await sendJson('PATCH', '/api/access/members/' + row.id, body);
      else {
        const created = await postJson<{ member: { id: number } }>('/api/access/members', body);
        const names = Array.from(new Set(servers.split(/[,，;；、\s]+/).map((item) => item.trim()).filter(Boolean)));
        for (const name of names) {
          try {
            await postJson(`/api/access/members/${created.member.id}/aliases`, { kind: 'username', value: name });
          } catch {
            setError((current) => current || `服务器用户名 ${name} 已被其他成员占用，未保存`);
          }
        }
      }
      saved('已保存成员 ' + body.display_name);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  const field = (key: keyof typeof fields): React.JSX.Element => <label className="field" key={key}>{fields[key]}
    <input className="text-input" value={draft[key] ?? ''} onChange={e => setDraft({ ...draft, [key]: e.target.value })} />
  </label>;
  return <div className="modal-backdrop" role="dialog" aria-label="成员档案"><div className="modal">
    <div className="modal-head"><h2>{row ? '编辑成员 · ' + row.display_name : '新增成员'}</h2></div>
    <div className="form-grid">{field('display_name')}{field('email')}{field('research_group')}</div>
    {!row ? <label className="field">服务器用户名（可选）
      <input className="text-input" placeholder="如 zhangs、lisi；多个用顿号或逗号分隔"
        value={servers} onChange={e => setServers(e.target.value)} />
      <span className="cell-note">用于匹配各主机上的 Linux 账号，保存后会自动更新账号匹配。</span>
    </label> : null}
    <details className="form-advanced" open={!!row}><summary>身份、学号与备注</summary>
      <div className="form-grid">
        <label className="field">身份<select value={draft.identity ?? ''} onChange={e => setDraft({ ...draft, identity: e.target.value })}>
          <option value="">未指定</option>{Object.entries(identities).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select></label>
        {field('student_id')}{field('cohort')}{field('note')}
      </div>
    </details>
    {error && <ErrorBanner message={error} />}
    <div className="modal-actions">
      <button className="btn-secondary" disabled={busy} onClick={close}>取消</button>
      <button className="btn-primary" disabled={busy || !draft.display_name.trim()} onClick={() => void save()}>保存</button>
    </div>
  </div></div>;
}

function AliasesDialog({ member, close }: { member: MemberRow; close: () => void }): React.JSX.Element {
  const [rows, setRows] = useState<Alias[]>([]);
  const [kind, setKind] = useState('username');
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(true);
  const path = '/api/access/members/' + member.id + '/aliases';
  useEffect(() => {
    fetchJson<{ aliases: Alias[] }>(path).then(data => setRows(data.aliases))
      .catch(e => setError(e.message)).finally(() => setBusy(false));
  }, [path]);
  async function change(row?: Alias): Promise<void> {
    if (row && !(await confirmAction({
      title: '移除成员别名',
      message: `确定移除别名「${row.value}」？`,
      confirmLabel: '移除',
      danger: true,
    }))) return;
    setBusy(true);
    setError('');
    try {
      if (row) {
        await sendJson('DELETE', path + '/' + row.id);
        setRows(rows.filter(item => item.id !== row.id));
      } else {
        const result = await postJson<{ alias: Alias }>(path, { kind, value: value.trim() });
        setRows([...rows, result.alias]);
        setValue('');
      }
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  return <div className="modal-backdrop" role="dialog" aria-label="成员别名"><div className="modal">
    <div className="modal-head"><h2>别名 · {memberLabel(member)}</h2><button className="btn-link" onClick={close}>关闭</button></div>
    <p className="muted">用户名别名可用于批量开通账号；变更后会自动重新匹配。</p>
    {rows.map(row => <div className="step-head" key={row.id}>
      <span>{aliasTypes[row.kind] || row.kind} · {row.value}</span>
      <button className="btn-link btn-link-danger" disabled={busy} onClick={() => void change(row)}>移除</button>
    </div>)}
    <div className="form-grid">
      <label className="field">类型<select value={kind} onChange={e => setKind(e.target.value)}>
        {Object.entries(aliasTypes).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select></label>
      <label className="field">别名<input className="text-input" maxLength={256} value={value} onChange={e => setValue(e.target.value)} /></label>
    </div>
    {error && <ErrorBanner message={error} />}
    <div className="modal-actions"><button className="btn-primary" disabled={busy || !value.trim()} onClick={() => void change()}>添加别名</button></div>
  </div></div>;
}
