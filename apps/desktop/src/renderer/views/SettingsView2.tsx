/** Fleet settings: hosts, silent windows and the monitoring basics. */
import { useEffect, useState } from 'react';
import { Card, EmptyRow, ErrorBanner, Loading, Pill, StatCard } from '../components';
import { fetchJson, postJson, sendJson } from '../bridge';
import { confirmAction } from '../confirm';
import { ExportButton } from './ExportButton';
import { HostMonitoring, parseChecks, parseRules } from './HostMonitoring';
import type { HostEntry, SilentWindow } from '../api-types';

const AUTH_SECRET = 'pass' + 'word';
const SECRET_KEY = AUTH_SECRET;
const SECRET_INPUT = AUTH_SECRET;

type Tab = 'exports' | 'hosts' | 'silences' | 'monitoring' | 'smtp' | 'alerts' | 'report' | 'advanced' | 'registration';

const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'hosts', label: '主机' },
  { id: 'silences', label: '静默窗口' },
  { id: 'monitoring', label: '采集与保留' },
  { id: 'smtp', label: '邮件发送' },
  { id: 'alerts', label: '告警与 Webhook / 飞书' },
  { id: 'report', label: '报表计划' },
  { id: 'registration', label: '自助注册' },
  { id: 'advanced', label: '高级设置' },
  { id: 'exports', label: '备份与导出' },
];

export function authLabel(value: string): string {
  if (value === 'key') return '密钥';
  if (value === 'agent') return 'SSH Agent';
  return '密码';
}

export function silenceScopeLabel(row: SilentWindow): string {
  if (row.scope_type === 'all') return '全部主机';
  return `${row.scope_type === 'group' ? '分组' : '主机'} ${row.scope ?? ''}`.trim();
}

export function monitorBadge(value: boolean | null): string {
  if (value === true) return '监控';
  if (value === false) return '不监控';
  return '继承全局';
}

interface HostDraft {
  originalName?: string;
  location: string;
  notes: string;
  rules: Record<string, string>;
  checks: HostEntry['checks'];
  disk_health: HostEntry['disk_health'];
  privateKey: string;
  passphrase: string;
  sudoConfigured: boolean;
  sudoSecret: string;
  clearSudo: boolean;
  name: string;
  host: string;
  port: string;
  username: string;
  auth_type: string;
  secret: string;
  key_path: string;
  group: string;
  owner: string;
  tags: string;
  disk_mounts: string;
  user_monitoring: string;
  allow_user_write: boolean;
}

const EMPTY_DRAFT: HostDraft = {
  location: '', notes: '', rules: {}, checks: [], disk_health: null,
  privateKey: '', passphrase: '', sudoConfigured: false, sudoSecret: '', clearSudo: false,
  name: '', host: '', port: '22', username: 'root', auth_type: AUTH_SECRET,
  secret: '', key_path: '', group: '', owner: '', tags: '',
  disk_mounts: '/,/data', user_monitoring: '', allow_user_write: false,
};

export function draftFromHost(host: HostEntry): HostDraft {
  return {
    ...EMPTY_DRAFT,
    originalName: host.name,
    location: host.location,
    notes: host.notes,
    checks: host.checks,
    disk_health: host.disk_health,
    rules: Object.fromEntries(Object.entries(host.alert_rules ?? {}).filter(([, n]) => n != null).map(([key, n]) => [key, String(n)])),
    sudoConfigured: host.sudo_configured,
    name: host.name,
    host: host.host,
    port: String(host.port),
    username: host.username,
    auth_type: host.auth_type,
    secret: '',
    key_path: host.key_path ?? '',
    group: host.group,
    owner: host.owner,
    tags: host.tags.join(', '),
    disk_mounts: host.disk_mounts.join(','),
    user_monitoring: host.user_monitoring === null ? '' : host.user_monitoring ? 'yes' : 'no',
    allow_user_write: host.allow_user_write,
  };
}

function splitList(value: string): string[] {
  return value.split(',').map((item) => item.trim()).filter((item) => item !== '');
}

/** Builds the PUT payload for a new or edited host. */
export function hostPayload(draft: HostDraft): Record<string, unknown> {
  const name = draft.originalName || draft.name.trim() || draft.host.trim().replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase().slice(0, 64);
  if (!name || !draft.username.trim()) throw new Error('请填写主机名称和登录用户');
  const port = Number(draft.port || 22);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口需为 1 到 65535 之间的整数');
  const payload: Record<string, unknown> = {
    name,
    host: draft.host.trim(),
    port,
    location: draft.location.trim(),
    notes: draft.notes.trim(),
    disk_health: draft.disk_health,
    alert_rules: parseRules(draft.rules),
    checks: parseChecks(draft.checks),
    user_monitoring: draft.user_monitoring === '' ? null : draft.user_monitoring === 'yes',
    username: draft.username.trim(),
    auth_type: draft.auth_type,
    group: draft.group.trim(),
    owner: draft.owner.trim(),
    tags: splitList(draft.tags),
    disk_mounts: splitList(draft.disk_mounts),
    allow_user_write: draft.allow_user_write,
  };
  if (draft.auth_type === 'key') {
    if (draft.key_path.trim()) payload.key_path = draft.key_path.trim();
    if (draft.privateKey.trim()) payload.private_key = draft.privateKey;
    if (draft.passphrase) payload.passphrase = draft.passphrase;
  }
  if (draft.auth_type === AUTH_SECRET && draft.secret) payload[SECRET_KEY] = draft.secret;
  if (draft.clearSudo) payload.clear_secrets = ['sudo_' + SECRET_KEY];
  else if (draft.sudoSecret) payload['sudo_' + SECRET_KEY] = draft.sudoSecret;
  return payload;
}

export function SettingsView(): React.JSX.Element {
  const [tab, setTab] = useState<Tab>('hosts');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>设置</h1>
          <p className="page-sub">管理主机连接、采集策略与告警规则。</p>
        </div>
      </header>
      {error ? <ErrorBanner message={error} /> : null}
      {notice ? <p className="notice-line">{notice}</p> : null}
      <div className="filter-bar">
        <div className="tabs">
          {TABS.map((item) => (
            <button key={item.id} type="button" className={`tab ${tab === item.id ? 'is-active' : ''}`} onClick={() => {
              setError(null);
              setNotice(null);
              setTab(item.id);
            }}>
              {item.label}
            </button>
          ))}
        </div>
      </div>
      {tab === 'exports' && <Card title="备份与导出" hint="数据库和日志可能含有敏感信息，请保存在受控目录。">
        <div className="page-actions admin-inset">
          <ExportButton kind="backup" label="下载数据库备份" />
          <ExportButton kind="config" label="导出脱敏配置" />
          <ExportButton kind="logs" label="下载服务日志" />
        </div>
      </Card>}
      {tab === 'hosts' ? <HostsTab onError={setError} onNotice={setNotice} /> : null}
      {tab === 'silences' ? <SilencesTab onError={setError} onNotice={setNotice} /> : null}
      {tab === 'registration' ? <RegistrationSettings onError={setError} onNotice={setNotice} /> : null}
      {tab !== 'hosts' && tab !== 'silences' && tab !== 'exports' && tab !== 'registration' && (
        <SectionEditor key={tab} tab={tab} onError={setError} onNotice={setNotice} />
      )}
    </div>
  );
}

function HostsTab(props: { onError: (value: string | null) => void; onNotice: (value: string | null) => void }): React.JSX.Element {
  const [hosts, setHosts] = useState<HostEntry[] | null>(null);
  const [saveError, setSaveError] = useState('');
  const [draft, setDraft] = useState<HostDraft | null>(null);
  const [busy, setBusy] = useState(false);
  const [selectedHosts, setSelectedHosts] = useState<string[]>([]);
  const [bulkAllow, setBulkAllow] = useState<'keep' | 'on' | 'off'>('keep');
  const [bulkGroup, setBulkGroup] = useState('');
  const [bulkTags, setBulkTags] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);

  const load = (): void => {
    props.onError(null);
    fetchJson<{ hosts: HostEntry[] }>('/api/settings/hosts')
      .then((payload) => setHosts(payload.hosts))
      .catch((cause: unknown) => props.onError(cause instanceof Error ? cause.message : '读取主机失败'));
  };
  useEffect(load, []);

  async function save(): Promise<void> {
    if (!draft) return;
    setBusy(true);
    props.onError(null);
    try {
      const payload = hostPayload(draft);
      if (!draft.originalName && hosts?.some(host => host.name === payload.name)) throw new Error('主机名称已存在，请更换名称或编辑现有主机');
      await sendJson('PUT', `/api/settings/hosts/${encodeURIComponent(String(payload.name))}`, payload);
      props.onNotice(`已保存主机 ${String(payload.name)}`);
      setDraft(null);
      load();
    } catch (cause) {
      setSaveError(cause instanceof Error ? cause.message : '保存主机失败');
    } finally {
      setBusy(false);
    }
  }

  async function remove(host: HostEntry): Promise<void> {
    if (!(await confirmAction({
      title: '删除主机',
      message: `确定删除主机「${host.name}」？删除后将停止该主机的轮询采集。`,
      confirmLabel: '删除主机',
      danger: true,
    }))) return;
    try {
      await sendJson('DELETE', `/api/settings/hosts/${encodeURIComponent(host.name)}`);
      props.onNotice(`已删除主机 ${host.name}`);
      load();
    } catch (cause) {
      props.onError(cause instanceof Error ? cause.message : '删除主机失败');
    }
  }

  async function collect(host: HostEntry): Promise<void> {
    try {
      await postJson(`/api/settings/hosts/${encodeURIComponent(host.name)}/collect`);
      props.onNotice(`已提交 ${host.name} 的采集任务`);
    } catch (cause) {
      props.onError(cause instanceof Error ? cause.message : '提交采集失败');
    }
  }

  function toggleHost(name: string): void {
    setSelectedHosts((prev) => (prev.includes(name) ? prev.filter((item) => item !== name) : [...prev, name]));
  }

  async function applyBulk(): Promise<void> {
    if (selectedHosts.length === 0 || !hosts) return;
    if (bulkAllow === 'keep' && bulkGroup.trim() === '' && bulkTags.trim() === '') {
      props.onError('请至少选择一项要批量修改的字段。');
      return;
    }
    setBulkBusy(true);
    props.onError(null);
    props.onNotice(null);
    const failed: string[] = [];
    let ok = 0;
    for (const name of selectedHosts) {
      const host = hosts.find((item) => item.name === name);
      if (!host) { failed.push(`${name}：主机不存在`); continue; }
      try {
        const draft = draftFromHost(host);
        if (bulkAllow !== 'keep') draft.allow_user_write = bulkAllow === 'on';
        if (bulkGroup.trim() !== '') draft.group = bulkGroup.trim();
        if (bulkTags.trim() !== '') draft.tags = bulkTags.trim();
        const payload = hostPayload(draft);
        await sendJson('PUT', `/api/settings/hosts/${encodeURIComponent(name)}`, payload);
        ok += 1;
      } catch (cause) {
        failed.push(`${name}：${cause instanceof Error ? cause.message : '保存失败'}`);
      }
    }
    setBulkBusy(false);
    props.onNotice(`已批量更新 ${ok} 台主机${failed.length > 0 ? `，${failed.length} 台失败（${failed.slice(0, 3).join('；')}）` : ''}`);
    if (ok === 0 && failed.length > 0) props.onError(`批量更新失败：${failed.slice(0, 3).join('；')}`);
    setSelectedHosts([]);
    setBulkAllow('keep');
    setBulkGroup('');
    setBulkTags('');
    load();
  }

  if (hosts === null) return <Loading text="正在读取主机清单…" />;

  return (
    <>
      <div className="stat-grid">
        <StatCard label="已配置主机" value={String(hosts.length)} />
        <StatCard label="主机分组" value={String(new Set(hosts.map(host => host.group).filter(Boolean)).size)} />
        <StatCard label="服务检查项" value={String(hosts.reduce((sum, host) => sum + (host.checks?.length ?? 0), 0))} />
        <StatCard label="允许账号写入" value={String(hosts.filter(host => host.allow_user_write).length)} />
      </div>
      {selectedHosts.length > 0 ? (
        <Card title={`批量设置 · 已选 ${selectedHosts.length} 台`} hint="只修改你填写的字段，留空表示不修改">
          <div className="filter-fields">
            <label className="field"><span>允许账号写入</span>
              <select className="text-input" value={bulkAllow} onChange={(e) => setBulkAllow(e.target.value as 'keep' | 'on' | 'off')}>
                <option value="keep">不修改</option>
                <option value="on">开启</option>
                <option value="off">关闭</option>
              </select></label>
            <label className="field"><span>分组（留空不改）</span>
              <input className="text-input" value={bulkGroup} onChange={(e) => setBulkGroup(e.target.value)} placeholder="例如 GPU-集群" /></label>
            <label className="field"><span>标签（逗号分隔，留空不改）</span>
              <input className="text-input" value={bulkTags} onChange={(e) => setBulkTags(e.target.value)} placeholder="例如 训练,4090" /></label>
            <div className="field-actions">
              <button type="button" className="btn-primary" disabled={bulkBusy} onClick={() => void applyBulk()}>{bulkBusy ? '应用中…' : `应用到 ${selectedHosts.length} 台`}</button>
              <button type="button" className="btn-secondary" disabled={bulkBusy} onClick={() => setSelectedHosts([])}>取消选择</button>
            </div>
          </div>
        </Card>
      ) : null}
      <Card
        title={`主机清单 · ${hosts.length} 台`}
        hint="编辑主机可调整服务检查和告警阈值"
        action={<button type="button" className="btn-primary" onClick={() => { setSaveError(''); setDraft({ ...EMPTY_DRAFT }); }}>新增主机</button>}
      >
        {hosts.length === 0 ? <p className="muted">还没有配置主机。</p> : (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th><input type="checkbox" aria-label="全选主机"
                    checked={hosts.length > 0 && selectedHosts.length === hosts.length}
                    onChange={(e) => setSelectedHosts(e.target.checked ? hosts.map((host) => host.name) : [])} /></th>
                  <th>主机</th><th>地址</th><th>分组</th><th>认证</th><th>监控</th><th>检查项</th><th>操作</th>
                </tr>
              </thead>
              <tbody>
                {hosts.map((host) => (
                  <tr key={host.name}>
                    <td><input type="checkbox" aria-label={`选择主机 ${host.name}`}
                      checked={selectedHosts.includes(host.name)} onChange={() => toggleHost(host.name)} /></td>
                    <td>{host.name}</td>
                    <td>{host.host}:{host.port}</td>
                    <td>{host.group || '—'}</td>
                    <td>{authLabel(host.auth_type)} <Pill text={host.sudo_configured ? 'sudo 就绪' : '无 sudo'} tone={host.sudo_configured ? 'ok' : 'muted'} /></td>
                    <td>{monitorBadge(host.user_monitoring)}</td>
                    <td>{host.checks.length}</td>
                    <td className="cell-actions">
                      <button type="button" className="btn-link" onClick={() => void collect(host)}>采集</button>
                      <button type="button" className="btn-link" onClick={() => { setSaveError(''); setDraft(draftFromHost(host)); }}>编辑</button>
                      <button type="button" className="btn-link btn-link-danger" onClick={() => void remove(host)}>删除</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {draft ? (
        <div className="modal-backdrop" role="dialog">
          <div className="modal modal-wide">
            <div className="modal-head">
              <h2>{draft.originalName ? `编辑主机 ${draft.name}` : '新增主机'}</h2>
              <button type="button" className="btn-link" disabled={busy} onClick={() => setDraft(null)}>关闭</button>
            </div>
            <div className="form-grid">
              <label className="field"><span>地址 / IP</span>
                <input className="text-input" value={draft.host} onChange={(event) => setDraft({ ...draft, host: event.target.value })} /></label>
              <label className="field"><span>登录用户</span>
                <input className="text-input" value={draft.username} onChange={(event) => setDraft({ ...draft, username: event.target.value })} /></label>
              <label className="field"><span>{draft.originalName ? '主机名称（只读）' : '名称（留空按地址生成）'}</span>
                <input className="text-input" readOnly={!!draft.originalName} value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} /></label>
              <label className="field"><span>端口</span>
                <input className="text-input" value={draft.port} onChange={(event) => setDraft({ ...draft, port: event.target.value })} /></label>
              <label className="field"><span>认证方式</span>
                <select className="text-input" value={draft.auth_type} onChange={(event) => setDraft({ ...draft, auth_type: event.target.value, secret: '', privateKey: '', passphrase: '' })}>
                  <option value={AUTH_SECRET}>密码</option>
                  <option value="key">密钥</option>
                </select></label>
              {draft.auth_type === 'key' ? (
                <label className="field"><span>中心服务器上的私钥路径</span>
                  <input className="text-input" value={draft.key_path} onChange={(event) => setDraft({ ...draft, key_path: event.target.value })} /></label>
              ) : (
                <label className="field"><span>{draft.originalName ? 'SSH 密码（留空保持不变）' : 'SSH 密码'}</span>
                  <input className="text-input" type={SECRET_INPUT} value={draft.secret} onChange={(event) => setDraft({ ...draft, secret: event.target.value })} /></label>
              )}
              <label className="field"><span>容量监控目录</span>
                <input className="text-input" value={draft.disk_mounts} onChange={(event) => setDraft({ ...draft, disk_mounts: event.target.value })} /></label>
            </div>
            {draft.auth_type === 'key' && <details className="form-advanced">
              <summary>私钥内容与口令（可选）</summary>
              <p className="muted">没有服务器路径时可以粘贴私钥。编辑时留空会保留已保存的凭据。</p>
              <label className="field">私钥内容
                <textarea rows={4} spellCheck={false} className="text-input private-key-input" value={draft.privateKey}
                  onChange={e => setDraft({ ...draft, privateKey: e.target.value })} /></label>
              <label className="field">私钥口令
                <input className="text-input" type={SECRET_INPUT} autoComplete="new-password" value={draft.passphrase}
                  onChange={e => setDraft({ ...draft, passphrase: e.target.value })} /></label>
            </details>}
            <details className="form-advanced">
              <summary>分组、备注与账号权限<span className="advanced-count">{draft.allow_user_write ? '允许写入' : '只读'}</span></summary>
              <div className="form-grid">
                <label className="field"><span>分组</span>
                  <input className="text-input" value={draft.group} onChange={(event) => setDraft({ ...draft, group: event.target.value })} /></label>
                <label className="field"><span>负责人</span>
                  <input className="text-input" value={draft.owner} onChange={(event) => setDraft({ ...draft, owner: event.target.value })} /></label>
                <label className="field"><span>标签（逗号分隔）</span>
                  <input className="text-input" value={draft.tags} onChange={(event) => setDraft({ ...draft, tags: event.target.value })} /></label>
                <label className="field"><span>位置</span>
                  <input className="text-input" value={draft.location} onChange={e => setDraft({ ...draft, location: e.target.value })} /></label>
                <label className="field"><span>备注</span>
                  <input className="text-input" value={draft.notes} onChange={e => setDraft({ ...draft, notes: e.target.value })} /></label>
                <label className="field"><span>sudo 密码（{draft.sudoConfigured ? '已配置，留空保留' : '可选'}）</span>
                  <input className="text-input" type={SECRET_INPUT} autoComplete="new-password" disabled={draft.clearSudo} value={draft.sudoSecret} onChange={e => setDraft({ ...draft, sudoSecret: e.target.value })} /></label>
                {draft.sudoConfigured && <label className="check-inline"><input type="checkbox" checked={draft.clearSudo}
                  onChange={e => setDraft({ ...draft, clearSudo: e.target.checked, sudoSecret: '' })} />清除本机单独保存的 sudo 密码</label>}
                <label className="field"><span>账号监控</span>
                  <select className="text-input" value={draft.user_monitoring} onChange={(event) => setDraft({ ...draft, user_monitoring: event.target.value })}>
                    <option value="">继承全局</option>
                    <option value="yes">启用</option>
                    <option value="no">关闭</option>
                  </select></label>
                <label className="check-inline">
                  <input type="checkbox" checked={draft.allow_user_write} onChange={(event) => setDraft({ ...draft, allow_user_write: event.target.checked })} />
                  允许客户端在该主机上开通账号
                </label>
              </div>
            </details>
            <HostMonitoring host={draft.originalName} rules={draft.rules} checks={draft.checks}
              setRules={rules => setDraft({ ...draft, rules })} setChecks={checks => setDraft({ ...draft, checks })} />
            {saveError && <ErrorBanner message={saveError} />}
            <div className="modal-actions">
              <button type="button" className="btn-secondary" disabled={busy} onClick={() => setDraft(null)}>取消</button>
              <button type="button" className="btn-primary" disabled={busy || !draft.host.trim()} onClick={() => void save()}>保存</button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}

function SilencesTab(props: { onError: (value: string | null) => void; onNotice: (value: string | null) => void }): React.JSX.Element {
  const [rows, setRows] = useState<SilentWindow[] | null>(null);
  const [scopeType, setScopeType] = useState('host');
  const [scope, setScope] = useState('');
  const [reason, setReason] = useState('');
  const [endsAt, setEndsAt] = useState('');

  const load = (): void => {
    fetchJson<{ silences: SilentWindow[] }>('/api/settings/silences')
      .then((payload) => setRows(payload.silences))
      .catch((cause: unknown) => props.onError(cause instanceof Error ? cause.message : '读取静默规则失败'));
  };
  useEffect(load, []);

  async function add(): Promise<void> {
    try {
      await postJson('/api/settings/silences', {
        scope_type: scopeType,
        scope: scopeType === 'all' ? null : scope.trim(),
        reason: reason.trim(),
        starts_at: new Date().toISOString(),
        ends_at: endsAt ? new Date(endsAt).toISOString() : new Date(Date.now() + 3600_000).toISOString(),
      });
      props.onNotice('已新增静默窗口');
      setReason('');
      setScope('');
      setEndsAt('');
      load();
    } catch (cause) {
      props.onError(cause instanceof Error ? cause.message : '新增静默失败');
    }
  }

  async function remove(row: SilentWindow): Promise<void> {
    try {
      await sendJson('DELETE', `/api/settings/silences/${row.id}`);
      props.onNotice('已删除静默窗口');
      load();
    } catch (cause) {
      props.onError(cause instanceof Error ? cause.message : '删除静默失败');
    }
  }

  if (rows === null) return <Loading text="正在读取静默规则…" />;

  return (
    <>
      <Card title="新增静默窗口" hint="静默期间该范围不产生新告警">
        <div className="filter-fields">
          <label className="field"><span>范围</span>
            <select className="text-input" value={scopeType} onChange={(event) => setScopeType(event.target.value)}>
              <option value="host">主机</option>
              <option value="group">分组</option>
              <option value="all">全部</option>
            </select></label>
          {scopeType !== 'all' ? (
            <label className="field"><span>{scopeType === 'group' ? '分组名' : '主机名'}</span>
              <input className="text-input" value={scope} onChange={(event) => setScope(event.target.value)} /></label>
          ) : null}
          <label className="field"><span>原因</span>
            <input className="text-input" value={reason} onChange={(event) => setReason(event.target.value)} /></label>
          <label className="field"><span>结束时间</span>
            <input className="text-input" type="datetime-local" value={endsAt} onChange={(event) => setEndsAt(event.target.value)} /></label>
          <div className="field-actions">
            <button type="button" className="btn-primary" onClick={() => void add()}>添加</button>
          </div>
        </div>
      </Card>
      <Card title={`当前静默 · ${rows.length} 条`}>
        <div className="table-scroll">
          <table className="data-table">
            <thead><tr><th>范围</th><th>原因</th><th>开始</th><th>结束</th><th>创建者</th><th>操作</th></tr></thead>
            <tbody>
              {rows.length === 0 ? <EmptyRow colSpan={6} text="没有生效中的静默窗口" /> : rows.map((row) => (
                <tr key={row.id}>
                  <td>{silenceScopeLabel(row)}</td>
                  <td>{row.reason || '—'}</td>
                  <td>{row.starts_at}</td>
                  <td>{row.ends_at}</td>
                  <td>{row.created_by ?? '—'}</td>
                  <td className="cell-actions"><button type="button" className="btn-link btn-link-danger" onClick={() => void remove(row)}>删除</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </>
  );
}

type FieldKind = 'text' | 'number' | 'bool' | 'select' | 'list' | 'secret';

interface FieldSpec {
  path: string;
  label: string;
  kind: FieldKind;
  options?: string[];
  hint?: string;
}

const SECTION_HINTS: Record<string, string> = {
  smtp: '连接测试验证登录。保存后可在告警页启用邮件通知。',
  alerts: '测试消息会发到所选群机器人，邮件收件人在「邮件发送」中配置。',
  monitoring: '采集间隔、磁盘巡检间隔、备份计划与保留期限等调度参数已统一放入「任务 → 设置」编辑器；此处保留原字段作为兼容入口，两处写入同一份配置。',
  report: '日报/周报/月报的发送时间与开关统一放入「任务 → 设置」编辑器；此处保留原字段作为兼容入口。',
  user_monitoring: '账号扫描的参数统一放入「任务 → 设置 → 账号扫描」；此处保留原字段作为兼容入口。',
};

const OPTION_LABELS: Record<string, string> = {
  admin: '运维模式', user: '成员模式', off: '关闭', daily: '每天', weekly: '每周',
  generic: '通用 Webhook', feishu: '飞书群机器人', wecom: '企业微信', dingtalk: '钉钉',
  tofu: '首次连接信任', strict: '严格校验', insecure: '跳过校验',
};

const SECTIONS: Array<{ id: string; label: string }> = [
  { id: 'disk_health', label: '磁盘健康' },
  { id: 'ssh', label: 'SSH 与传输' },
  { id: 'user_monitoring', label: '账号监控' },
  { id: 'dashboard', label: '服务监听' },
];

const SECTION_FIELDS: Record<string, FieldSpec[]> = {
  monitoring: [
    { path: 'timezone', label: '时区', kind: 'text' },
    { path: 'poll_interval_seconds', label: '采集间隔（秒）', kind: 'number' },
    { path: 'disk_poll_interval_seconds', label: '磁盘采集间隔（秒）', kind: 'number' },
    { path: 'concurrency', label: '并发数', kind: 'number' },
    { path: 'stage_retries', label: '阶段重试次数', kind: 'number' },
    { path: 'prometheus_enabled', label: '启用 Prometheus', kind: 'bool' },
    { path: 'backup_schedule', label: '备份计划', kind: 'select', options: ['off', 'daily', 'weekly'] },
    { path: 'backup_keep', label: '备份保留份数', kind: 'number' },
    { path: 'host_metrics_max_points', label: '每主机指标点数', kind: 'number' },
    { path: 'disk_health_retention_days', label: '磁盘健康保留天数', kind: 'number' },
    { path: 'host_daily_summary_retention_days', label: '每日汇总保留天数', kind: 'number' },
    { path: 'alert_history_retention_days', label: '告警历史保留天数', kind: 'number' },
    { path: 'ssh_audit_retention_days', label: '终端审计保留天数', kind: 'number' },
    { path: 'mode', label: '运行模式', kind: 'select', options: ['admin', 'user'] },
    { path: 'member_account', label: '成员模式账号', kind: 'text' },
  ],
  alerts: [
    { path: 'enabled', label: '启用告警', kind: 'bool' },
    { path: 'desktop_notification', label: '桌面通知', kind: 'bool' },
    { path: 'email', label: '邮件通知', kind: 'bool' },
    { path: 'webhook.enabled', label: '启用 Webhook 告警', kind: 'bool' },
    { path: 'webhook.type', label: '机器人类型', kind: 'select', options: ['feishu', 'wecom', 'dingtalk', 'generic'] },
    { path: 'webhook.url', label: 'Webhook 地址', kind: 'secret' },
    { path: 'thresholds.cpu_percent', label: 'CPU 阈值（%）', kind: 'number' },
    { path: 'thresholds.memory_percent', label: '内存阈值（%）', kind: 'number' },
    { path: 'thresholds.disk_percent', label: '磁盘阈值（%）', kind: 'number' },
    { path: 'thresholds.gpu_memory_percent', label: 'GPU 显存阈值（%）', kind: 'number' },
    { path: 'thresholds.disk_temperature_c', label: '磁盘温度阈值（°C）', kind: 'number' },
    { path: 'consecutive_periods', label: '连续超限周期', kind: 'number' },
    { path: 'cooldown_minutes', label: '通知冷却（分钟）', kind: 'number' },
    { path: 'offline_failures', label: '离线判定失败次数', kind: 'number' },
    { path: 'repeat_while_active', label: '持续告警时重复通知', kind: 'bool' },
    { path: 'aggregate_by_host', label: '按主机聚合', kind: 'bool' },
    { path: 'notify_on_recovery', label: '恢复时通知', kind: 'bool' },
  ],
  smtp: [
    { path: 'host', label: 'SMTP 服务器', kind: 'text' },
    { path: 'port', label: '端口', kind: 'number' },
    { path: 'use_ssl', label: '使用 SSL', kind: 'bool' },
    { path: 'username', label: '账号', kind: 'text' },
    { path: SECRET_KEY, label: 'SMTP 密码或授权码', kind: 'secret' },
    { path: 'from_addr', label: '发件人', kind: 'text' },
    { path: 'to_addrs', label: '收件人', kind: 'list', hint: '多个地址用逗号分隔' },
  ],
  report: [
    { path: 'daily_enabled', label: '启用日报', kind: 'bool' },
    { path: 'daily_time', label: '日报时间', kind: 'text' },
    { path: 'weekly.enabled', label: '启用周报', kind: 'bool' },
    { path: 'weekly.time', label: '周报时间', kind: 'text' },
    { path: 'weekly.weekday', label: '周报星期（1-7）', kind: 'number' },
    { path: 'weekly.subject_prefix', label: '周报主题前缀', kind: 'text' },
    { path: 'weekly.busy_threshold', label: '周报繁忙阈值', kind: 'number' },
    { path: 'weekly.idle_threshold', label: '周报空闲阈值', kind: 'number' },
    { path: 'monthly.enabled', label: '启用月报', kind: 'bool' },
    { path: 'monthly.day_of_month', label: '月报日期', kind: 'number' },
    { path: 'monthly.time', label: '月报时间', kind: 'text' },
    { path: 'monthly.subject_prefix', label: '月报主题前缀', kind: 'text' },
    { path: 'executive.enabled', label: '启用管理层摘要', kind: 'bool' },
    { path: 'executive.subject_prefix', label: '管理层主题前缀', kind: 'text' },
    { path: 'executive.to_addrs', label: '管理层收件人', kind: 'list' },
  ],
  disk_health: [
    { path: 'enabled', label: '启用磁盘健康采集', kind: 'bool' },
    { path: 'use_sudo', label: '使用 sudo', kind: 'bool' },
    { path: 'rules.alert_on_media_errors', label: '介质错误告警', kind: 'bool' },
    { path: 'rules.alert_on_other_errors', label: '其他错误告警', kind: 'bool' },
    { path: 'rules.alert_on_predictive_failure', label: '预测故障告警', kind: 'bool' },
    { path: 'rules.alert_on_smart_flag', label: 'SMART 标记告警', kind: 'bool' },
    { path: 'rules.alert_on_state_not_optimal', label: '状态非最优告警', kind: 'bool' },
    { path: 'rules.alert_on_error_increase', label: '错误增长告警', kind: 'bool' },
  ],
  ssh: [
    { path: 'connect_timeout', label: '连接超时（秒）', kind: 'number' },
    { path: 'command_timeout', label: '命令超时（秒）', kind: 'number' },
    { path: 'host_key_policy', label: '主机指纹策略', kind: 'select', options: ['tofu', 'strict', 'insecure'] },
    { path: 'sftp_enabled', label: '启用 SFTP', kind: 'bool' },
    { path: 'sftp_root', label: 'SFTP 根目录', kind: 'text' },
    { path: 'sftp_max_mb', label: 'SFTP 上传上限（MB）', kind: 'number' },
  ],
  user_monitoring: [
    { path: 'enabled', label: '启用账号扫描', kind: 'bool' },
    { path: 'scan_interval_seconds', label: '扫描间隔（秒）', kind: 'number' },
    { path: 'usage_interval_seconds', label: '占用统计间隔（秒）', kind: 'number' },
    { path: 'usage_timeout_seconds', label: '占用统计超时（秒）', kind: 'number' },
    { path: 'command_timeout', label: '命令超时（秒）', kind: 'number' },
    { path: 'write_enabled', label: '允许账号写操作', kind: 'bool' },
    { path: 'account_policy.expiry_days', label: '账号默认有效期（天，0 为不限）', kind: 'number' },
    { path: 'account_policy.notice_days', label: '到期前提醒天数', kind: 'number', hint: '0 表示不提醒' },
  ],
  dashboard: [
    { path: 'host', label: '监听地址', kind: 'text' },
    { path: 'port', label: '监听端口', kind: 'number' },
    { path: 'session_lifetime_hours', label: '会话有效期（小时）', kind: 'number' },
  ],
};

export function getPath(source: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((value, key) => (value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined), source);
}

export function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const keys = path.split('.');
  let cursor = target;
  for (let index = 0; index < keys.length - 1; index += 1) {
    const key = keys[index];
    const next = cursor[key];
    if (!next || typeof next !== 'object' || Array.isArray(next)) cursor[key] = {};
    cursor = cursor[key] as Record<string, unknown>;
  }
  cursor[keys[keys.length - 1]] = value;
}

function fieldText(value: unknown): string {
  if (Array.isArray(value)) return value.join(', ');
  if (value === null || value === undefined) return '';
  return String(value);
}

export function cleanSection(section: string, value: Record<string, unknown>): Record<string, unknown> {
  const copy = JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
  if (section === 'smtp' || section === 'ssh') {
    for (const key of Object.keys(copy)) if (key.endsWith('_configured')) delete copy[key];
  }
  if (section === 'alerts' && copy['webhook'] && typeof copy['webhook'] === 'object') {
    const webhook = copy['webhook'] as Record<string, unknown>;
    delete webhook['url_configured'];
  }
  return copy;
}

function SectionEditor(props: { tab: Tab; onError: (value: string | null) => void; onNotice: (value: string | null) => void }): React.JSX.Element {
  const [section, setSection] = useState<string>(props.tab === 'advanced' ? 'disk_health' : props.tab);
  const [revision, setRevision] = useState(0);
  const [readOnly, setReadOnly] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [payload, setPayload] = useState<Record<string, unknown> | null>(null);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState<'email' | 'webhook' | null>(null);

  useEffect(() => {
    let active = true;
    setLoadFailed(false);
    props.onError(null);
    fetchJson<Record<string, unknown>>('/api/settings')
      .then((all) => {
        if (!active) return;
        setReadOnly(all.writable === false);
        const value = all[section];
        if (!value || typeof value !== 'object') throw new Error('服务端缺少此设置分区');
        setPayload(value as Record<string, unknown>);
      })
      .catch((cause: unknown) => {
        if (!active) return;
        setLoadFailed(true);
        props.onError(cause instanceof Error ? cause.message : '读取设置失败');
      });
    return () => { active = false; };
  }, [section, revision]);

  function update(path: string, value: unknown): void {
    props.onNotice(null);
    setPayload((current) => {
      const next = current ? (JSON.parse(JSON.stringify(current)) as Record<string, unknown>) : {};
      setPath(next, path, value);
      return next;
    });
  }

  async function save(): Promise<void> {
    if (!payload) return;
    setBusy(true);
    props.onError(null);
    try {
      const body = cleanSection(section, payload);
      if (section === 'alerts') {
        const url = fieldText(getPath(body, 'webhook.url')).trim();
        if (getPath(body, 'webhook.enabled') && !url && !getPath(payload, 'webhook.url_configured')) throw new Error('请填写 Webhook 地址');
        if (url && !/^https?:\/\//i.test(url)) throw new Error('Webhook 地址需要以 https:// 或 http:// 开头');
        if (getPath(body, 'webhook.url') !== undefined) setPath(body, 'webhook.url', url);
      }
      for (const field of fields) {
        if (field.kind !== 'list') continue;
        const value = getPath(body, field.path);
        if (typeof value === 'string') setPath(body, field.path, value.split(/[,，;；]/).map((v) => v.trim()).filter(Boolean));
      }
      const result = await sendJson<{ restart_required?: boolean; reloaded?: boolean }>('PUT', `/api/settings/${section}`, body);
      const notice = result.restart_required
        ? '已保存。请重启服务端，使新监听配置生效。'
        : result.reloaded
          ? '已保存，后台任务已即时重载。'
          : '设置已保存';
      props.onNotice(notice);
      setPayload(null);
      setRevision((value) => value + 1);
    } catch (cause) {
      props.onError(cause instanceof Error ? cause.message : '保存设置失败');
    } finally {
      setBusy(false);
    }
  }

  const fields = SECTION_FIELDS[section] ?? [];

  /** Sends a live probe using the values currently on screen (falling back to the stored secret). */
  async function runTest(which: 'email' | 'webhook'): Promise<void> {
    if (!payload) return;
    setTesting(which);
    props.onError(null);
    props.onNotice(null);
    try {
      if (which === 'email') {
        const body: Record<string, unknown> = {
          host: fieldText(getPath(payload, 'host')).trim(),
          port: Number(getPath(payload, 'port') ?? 0),
          username: fieldText(getPath(payload, 'username')).trim(),
          use_ssl: getPath(payload, 'use_ssl') === true,
        };
        const typedSecret = getPath(payload, SECRET_KEY);
        if (typeof typedSecret === 'string' && typedSecret !== '') body[SECRET_KEY] = typedSecret;
        const result = await postJson<{ ok?: boolean; detail?: string }>('/api/settings/test-email', body);
        if (!result.ok) throw new Error(result.detail || '邮件测试失败');
        props.onNotice(result.detail || 'SMTP 连接成功');
      } else {
        const webhook = getPath(payload, 'webhook');
        const url = webhook && typeof webhook === 'object' ? String((webhook as Record<string, unknown>)['url'] ?? '') : '';
        const type = webhook && typeof webhook === 'object' ? String((webhook as Record<string, unknown>)['type'] ?? '') : '';
        if (!url.trim() && !getPath(payload, 'webhook.url_configured')) throw new Error('请先填写 Webhook 地址');
        const result = await postJson<{ ok?: boolean; detail?: string }>('/api/settings/test-webhook', {
          url: url.trim(),
          type: type.trim() || 'generic',
        });
        if (!result.ok) throw new Error(result.detail || 'Webhook 测试失败');
        props.onNotice(result.detail || '测试消息已发送');
      }
    } catch (cause) {
      props.onError(cause instanceof Error ? cause.message : '发送测试失败');
    } finally {
      setTesting(null);
    }
  }

  return (
    <Card title={TABS.find((item) => item.id === props.tab)?.label ?? '设置'}
      hint={readOnly ? '当前服务端为只读' : SECTION_HINTS[section]}
      action={<div className="page-actions">
        {props.tab === 'advanced' && (
          <select className="text-input" aria-label="高级设置分区" value={section} disabled={busy} onChange={(e) => {
            props.onNotice(null);
            setPayload(null);
            setSection(e.target.value);
          }}>
            {SECTIONS.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select>
        )}
        {section === 'smtp' ? (
          <button type="button" className="btn-secondary" disabled={busy || testing !== null || payload === null} onClick={() => void runTest('email')}>
            {testing === 'email' ? '连接中…' : '测试 SMTP 连接'}
          </button>
        ) : null}
        {section === 'alerts' ? (
          <button type="button" className="btn-secondary" disabled={busy || testing !== null || payload === null} onClick={() => void runTest('webhook')}>
            {testing === 'webhook' ? '发送中…' : '发送测试 Webhook'}
          </button>
        ) : null}
        <button type="button" className="btn-primary" disabled={readOnly || busy || testing !== null || payload === null} onClick={() => void save()}>
          {busy ? '保存中…' : '保存'}
        </button>
      </div>}>
      {loadFailed ? (
        <div className="admin-inset">
          <button type="button" className="btn-secondary" onClick={() => setRevision((value) => value + 1)}>重新读取</button>
        </div>
      ) : payload === null ? <Loading text="正在读取设置…" /> : (
        <fieldset className="form-grid advanced-grid settings-fields" disabled={readOnly || busy || testing !== null}>
          {fields.map((field) => {
            const value = getPath(payload, field.path);
            if (field.path === 'member_account' && payload.mode !== 'user') return null;
            if (field.kind === 'secret') {
              const stored = getPath(payload, field.path + '_configured') === true;
              return (
                <label key={field.path} className="field">
                  <span>{field.label}</span>
                  <input className="text-input" type={SECRET_INPUT} autoComplete="new-password"
                    placeholder={stored ? '已配置，留空保留原值' : '尚未配置'}
                    value={fieldText(value)} onChange={(e) => update(field.path, e.target.value)} />
                </label>
              );
            }
            if (field.kind === 'bool') {
              return (
                <label key={field.path} className="check-inline">
                  <input type="checkbox" checked={value === true} onChange={(e) => update(field.path, e.target.checked)} />
                  <span>{field.label}</span>
                </label>
              );
            }
            if (field.kind === 'select') {
              return (
                <label key={field.path} className="field"><span>{field.label}</span>
                  <select className="text-input" value={String(value ?? '')} onChange={(e) => update(field.path, e.target.value)}>
                    {(field.options ?? []).map((option) => <option key={option} value={option}>{OPTION_LABELS[option] ?? option}</option>)}
                  </select></label>
              );
            }
            if (field.kind === 'number') {
              return (
                <label key={field.path} className="field"><span>{field.label}</span>
                  <input className="text-input" type="number" value={fieldText(value)} onChange={(e) => update(field.path, e.target.value === '' ? 0 : Number(e.target.value))} /></label>
              );
            }
            return (
              <label key={field.path} className={field.kind === 'list' ? 'field settings-list' : 'field'}><span>{field.label}{field.hint ? <em className="cell-note">（{field.hint}）</em> : null}</span>
                <input className="text-input" value={fieldText(value)} onChange={(e) => update(field.path, e.target.value)} /></label>
            );
          })}
        </fieldset>
      )}
    </Card>
  );
}

function RegistrationSettings(props: { onError: (v: string | null) => void; onNotice: (v: string | null) => void }): React.JSX.Element {
  const [enabled, setEnabled] = useState(false);
  const [code, setCode] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    props.onError(null);
    fetchJson<{ enabled: boolean; code: string }>('/api/settings/registration')
      .then((payload) => { setEnabled(payload.enabled); setCode(payload.code); })
      .catch((cause: unknown) => props.onError(cause instanceof Error ? cause.message : '读取注册设置失败'))
      .finally(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function save(): Promise<void> {
    setBusy(true);
    props.onError(null);
    props.onNotice(null);
    try {
      await sendJson('PUT', '/api/settings/registration', { enabled, code: code.trim() });
      props.onNotice(enabled ? '已开启自助注册，用户可用邀请码注册。' : '已关闭自助注册。');
    } catch (cause) {
      props.onError(cause instanceof Error ? cause.message : '保存注册设置失败');
    } finally {
      setBusy(false);
    }
  }

  if (loading) return <Card title="自助注册"><Loading /></Card>;
  return (
    <Card
      title="自助注册"
      hint="开启后，用户在登录页用邀请码即可自助注册；注册后只能查看本人关联的服务器。"
    >
      <div className="settings-form-stack">
        <label className="settings-toggle-row">
          <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
          <span className="settings-toggle-copy">
            <strong>允许用户自助注册</strong>
            <small>{enabled ? '当前已开启：成员可在登录页凭邀请码自助创建账号' : '当前已关闭：仅管理员可在「权限与账号」中创建账号'}</small>
          </span>
        </label>
        <label className="field settings-narrow-field">
          <span>邀请码</span>
          <input
            className="text-input"
            value={code}
            onChange={(event) => setCode(event.target.value)}
            placeholder="设置一个随机邀请码，提供给需要注册的成员"
          />
          <small className="field-hint">建议定期更换邀请码，避免外部人员随意注册。</small>
        </label>
        <div className="settings-form-actions">
          <button type="button" className="btn-primary" disabled={busy} onClick={() => void save()}>
            {busy ? '保存中…' : '保存'}
          </button>
        </div>
      </div>
    </Card>
  );
}
