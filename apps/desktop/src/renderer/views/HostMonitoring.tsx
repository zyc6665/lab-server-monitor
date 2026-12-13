import { useState } from 'react';
import type { HostCheck } from '../api-types';
import { postJson } from '../bridge';

const limits = [
  ['cpu_percent', 'CPU (%)', 100], ['memory_percent', '内存 (%)', 100],
  ['disk_percent', '磁盘 (%)', 100], ['gpu_memory_percent', 'GPU 显存 (%)', 100],
  ['disk_temperature_c', '磁盘温度 (°C)', 120], ['consecutive_periods', '连续周期数', 10],
] as const;

type Rules = Record<string, string>;
export function parseRules(fields: Rules): Record<string, number> | null {
  const result: Record<string, number> = {};
  for (const [key, label, max] of limits) {
    if (!fields[key]?.trim()) continue;
    const value = Number(fields[key]);
    if (!Number.isFinite(value) || value < 1 || value > max) throw new Error(label + ' 需在 1 到 ' + max + ' 之间');
    if (key === 'consecutive_periods' && !Number.isInteger(value)) throw new Error('连续周期数需为整数');
    result[key] = value;
  }
  return Object.keys(result).length ? result : null;
}

export function parseChecks(rows: HostCheck[]): HostCheck[] {
  if (rows.length > 20) throw new Error('最多支持 20 项服务检查');
  const names = new Set<string>();
  return rows.map((row, index) => {
    const name = row.name.trim();
    const target = row.target.trim();
    const expected = row.expected?.trim() || null;
    const prefix = '第 ' + (index + 1) + ' 项检查';
    if (!name || !target) throw new Error(prefix + '需要填写名称和目标');
    if (names.has(name.toLowerCase())) throw new Error('检查名称重复，' + name);
    names.add(name.toLowerCase());
    if (!Number.isInteger(row.timeout_seconds) || row.timeout_seconds < 1 || row.timeout_seconds > 30)
      throw new Error(prefix + '的超时需为 1 到 30 秒的整数');
    if (expected && !/^\d{3}(-\d{3})?$/.test(expected)) throw new Error(prefix + '的预期状态码格式应为 200 或 200-299');
    return { ...row, name, target, expected };
  });
}

const hints: Record<string, string> = {
  tcp: '127.0.0.1:8080', http: 'http://localhost/health', process: 'nginx', service: 'nginx.service',
};

export function HostMonitoring({ host, rules, checks, setRules, setChecks }: {
  host?: string; rules: Rules; checks: HostCheck[];
  setRules: (next: Rules) => void; setChecks: (next: HostCheck[]) => void;
}): React.JSX.Element {
  const [testing, setTesting] = useState(false);
  const [message, setMessage] = useState('');
  const count = Object.values(rules).filter(Boolean).length;
  function change(next: HostCheck[]): void {
    setMessage('');
    setChecks(next);
  }
  async function test(row: HostCheck): Promise<void> {
    if (!host || testing) return;
    setTesting(true);
    setMessage('正在测试 ' + row.name + '…');
    try {
      const result = await postJson<{ ok: boolean; error?: string; results?: { status: string; message?: string }[] }>(
        '/api/settings/hosts/' + encodeURIComponent(host) + '/checks/test', parseChecks([row])[0],
      );
      const item = result.results?.[0];
      setMessage(row.name + ' · ' + (result.ok && item ? [item.status, item.message].filter(Boolean).join(' · ') : result.error || '检查未执行'));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '测试失败');
    } finally { setTesting(false); }
  }
  return <>
    <details className="form-advanced">
      <summary>单机告警阈值<span className="advanced-count">{count ? count + ' 项覆盖' : '继承全局'}</span></summary>
      <p className="muted">留空的项目使用全局设置。</p>
      <div className="form-grid">
        {limits.map(([key, label, max]) => <label className="field" key={key}><span>{label}</span>
          <input className="text-input" type="number" min={1} max={max} step={max === 10 ? 1 : 'any'}
            value={rules[key] ?? ''} placeholder="继承全局" onChange={e => setRules({ ...rules, [key]: e.target.value })} />
        </label>)}
      </div>
    </details>
    <details className="form-advanced">
      <summary>服务检查<span className="advanced-count">{checks.length} / 20</span></summary>
      <p className="muted">{host ? '测试使用已保存的主机连接和当前检查内容。' : '保存主机后可单独测试检查项。'}</p>
      {checks.map((row, i) => {
        const update = (patch: Partial<HostCheck>): void => change(checks.map((c, j) => j === i ? { ...c, ...patch } : c));
        return <fieldset key={i} className="admin-fields" disabled={testing}>
          <div className="form-grid">
            <label className="field">名称<input className="text-input" maxLength={64} value={row.name} onChange={e => update({ name: e.target.value })} /></label>
            <label className="field">类型<select value={row.type} onChange={e => update({ type: e.target.value, expected: null })}>
              <option value="tcp">TCP</option><option value="http">HTTP</option><option value="process">进程</option><option value="service">系统服务</option>
            </select></label>
            <label className="field">目标<input className="text-input" maxLength={256} value={row.target} placeholder={hints[row.type]} onChange={e => update({ target: e.target.value })} /></label>
            <label className="field">超时（秒）<input className="text-input" type="number" min={1} max={30} value={row.timeout_seconds || ''} onChange={e => update({ timeout_seconds: Number(e.target.value) })} /></label>
            {row.type === 'http' && <label className="field">期望状态码<input className="text-input" placeholder="200-299" value={row.expected ?? ''} onChange={e => update({ expected: e.target.value })} /></label>}
            <div className="page-actions">
              <label className="check-inline"><input type="checkbox" checked={row.enabled} onChange={e => update({ enabled: e.target.checked })} />启用</label>
              {host && <button className="btn-link" disabled={!row.enabled} onClick={() => void test(row)}>测试</button>}
              <button className="btn-link btn-link-danger" onClick={() => change(checks.filter((_, j) => i !== j))}>移除</button>
            </div>
          </div>
        </fieldset>;
      })}
      {message && <p role="status">{message}</p>}
      <button className="btn-secondary" disabled={testing || checks.length >= 20} onClick={() => change([...checks, {
        name: '', type: 'tcp', target: '', timeout_seconds: 5, expected: null, enabled: true,
      }])}>添加检查</button>
    </details>
  </>;
}
