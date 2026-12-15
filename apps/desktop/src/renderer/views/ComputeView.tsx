/** Fleet GPU capacity: totals, per-model, per-user and per-host breakdowns. */
import { useState } from 'react';
import { Card, EmptyRow, ErrorBanner, Loading, Meter, StatCard } from '../components';
import { formatNumber, formatPercent, formatTime } from '../bridge';
import { useTelemetry } from '../telemetry';
import { usePolled } from '../usePoll';
import { LiveGpuPanel } from './LiveGpuPanel';
import { snapshotQuality, type GpuSnapshot } from './live-data';

interface ComputeModel {
  key: string;
  label: string;
  tier: string;
  tier_label: string;
  cards: number;
  vram_gb: number;
  used_gb: number | null;
  tflops: number;
  bandwidth_gbs: number;
  hosts: string[];
}

interface ComputeUser {
  user: string;
  memory_gb: number;
  share: number;
  cards: number;
  processes: number;
  hosts: string[];
  command: string;
}

interface ComputeHost extends GpuSnapshot {
  address?: string | null;
  group?: string | null;
  used_gb: number | null;
  vram_gb: number;
  vram_pct: number | null;
  util_avg: number | null;
  idle?: boolean;
}

interface ComputePayload {
  totals: {
    cards: number;
    vram_gb: number;
    used_gb: number | null;
    tflops: number;
    free_gb: number | null;
    vram_pct: number | null;
    pf16: number;
    bandwidth_gbs: number;
  };
  models: ComputeModel[];
  hosts: ComputeHost[];
  users: ComputeUser[];
  idle_hosts: ComputeHost[];
  notes: string[];
}

/** Chinese label for a card tier class. */
export function tierLabel(tier: string): string {
  switch (tier) {
    case 'training':
      return '训练';
    case 'inference':
      return '推理';
    case 'legacy':
      return '旧架构';
    default:
      return '通用';
  }
}

/** GPU memory in GB, one decimal. */
export function gb(value: unknown): string {
  if (value == null || value === '') return '—';
  const amount = Number(value);
  return Number.isFinite(amount) ? `${amount.toFixed(amount >= 100 ? 0 : 1)} GB` : '—';
}

function ComputeDetails({ hosts }: { hosts: ComputeHost[] }) {
  const [selected, setSelected] = useState('');
  const { series, now } = useTelemetry('all', selected || hosts[0]?.name);
  const names = [...new Set([...hosts.map(host => host.name),
    ...Object.keys(series).filter(name => series[name].some(point => point.gpus.length))])];
  const name = names.includes(selected) ? selected : names[0];
  if (!name) return null;
  const snapshot = hosts.find(host => host.name === name);
  return <Card title="逐卡监控" hint="最多保留近 10 分钟采样 · 空白表示缺测"
    action={names.length > 1 && <select aria-label="监控主机" value={name} onChange={event => setSelected(event.target.value)}>
      {names.map(item => <option key={item}>{item}</option>)}
    </select>}>
    <LiveGpuPanel key={name} name={name} now={now} snapshot={snapshot} points={series[name] ?? []} pulse />
  </Card>;
}

export function ComputeView(): React.JSX.Element {
  const { data, error, loading, reload } = usePolled<ComputePayload>('/api/compute');

  if (loading && !data) return <Loading text="正在汇总算力…" />;
  if (error && !data) return <ErrorBanner message={error} onRetry={reload} />;
  if (!data) return <Loading />;

  const t = data.totals;
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>算力概览</h1>
          <p className="page-sub">逐卡监控优先显示实时采样。汇总和明细表取自巡检与资产盘点，FP16 为理论峰值。</p>
        </div>
      </header>

      {error ? <ErrorBanner message={error} onRetry={reload} /> : null}

      <div className="stat-grid">
        <StatCard label="GPU 卡数" value={String(t.cards)} foot={`${data.models.length} 种型号 · 巡检有效 ${data.hosts.every(host => host.valid_cards != null) ? data.hosts.reduce((sum, host) => sum + (host.valid_cards ?? 0), 0) : '—'} 张`} />
        <StatCard label="巡检显存占用" value={gb(t.used_gb)} percent={t.vram_gb > 0 ? t.vram_pct : null}
          foot={`共 ${gb(t.vram_gb)} · ${t.vram_gb > 0 ? formatPercent(t.vram_pct) : '—'}`} />
        <StatCard label="FP16 峰值" value={`${formatNumber(t.pf16, 1)} PFLOPS`} foot={`${formatNumber(t.tflops, 0)} TFLOPS`} />
        <StatCard label="巡检空载主机" value={String(data.idle_hosts.length)} tone={data.idle_hosts.length > 0 ? 'warn' : 'default'} foot="平均利用率 ≤ 5% 且显存占用 < 10%" />
      </div>

      <ComputeDetails hosts={data.hosts} />

      <Card title="按卡型" hint="算力与带宽为单卡理论值 × 卡数">
        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th>型号</th><th>定位</th><th className="num">卡数</th><th className="num">显存</th>
                <th className="num">已用</th><th className="num">FP16 峰值</th><th className="num">带宽</th><th>所在主机</th>
              </tr>
            </thead>
            <tbody>
              {data.models.length === 0 ? <EmptyRow colSpan={8} text="还没有 GPU 数据，等一次采集完成后再看。" /> : null}
              {data.models.map((model) => (
                <tr key={model.key}>
                  <td className="cell-strong">{model.label}</td>
                  <td><span className={`tier-badge tier-${model.tier}`}>{model.tier_label || tierLabel(model.tier)}</span></td>
                  <td className="num">{model.cards}</td>
                  <td className="num">{gb(model.vram_gb)}</td>
                  <td className="num">{gb(model.used_gb)}
                    {model.vram_gb > 0 && model.used_gb != null && <meter className="vram-bar" min={0} max={model.vram_gb} value={model.used_gb} aria-label={`${model.label} 显存占用 (GB)`} />}
                  </td>
                  <td className="num">{formatNumber(model.tflops, 0)} TFLOPS</td>
                  <td className="num">{formatNumber(model.bandwidth_gbs, 0)} GB/s</td>
                  <td className="muted small">{model.hosts.join('、')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      {data.users.length > 0 ? (
        <Card title="按用户占用" hint="上次巡检持有显存的进程，按显存合计排序">
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr><th>用户</th><th className="num">显存</th><th className="num">占比</th><th className="num">卡数</th><th className="num">进程</th><th>主机</th><th>命令</th></tr>
              </thead>
              <tbody>
                {data.users.map((user) => (
                  <tr key={user.user}>
                    <td className="mono">{user.user}</td>
                    <td className="num mono">{gb(user.memory_gb)}</td>
                    <td className="num mono">{formatNumber(user.share, 1)}%</td>
                    <td className="num mono">{user.cards}</td>
                    <td className="num mono">{user.processes}</td>
                    <td className="muted">{user.hosts.join('、')}</td>
                    <td className="compute-cmd" title={user.command}>{user.command}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      ) : null}

      <Card title="按主机" hint="上次巡检的显存占用与 GPU 平均利用率">
        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr><th>主机</th><th>分组</th><th className="num">有效 / 总数</th><th>显存占用</th><th className="num">利用率</th><th className="num">FP16 峰值</th><th>巡检 / 盘点时间</th></tr>
            </thead>
            <tbody>
              {data.hosts.length === 0 ? <EmptyRow colSpan={7} text="还没有 GPU 数据。" /> : null}
              {data.hosts.map((host) => (
                <tr key={host.name} className={host.idle ? 'is-idle' : undefined}>
                  <td>{host.name} <span className="muted small">{host.address ?? ''}</span></td>
                  <td className="muted small">{host.group ?? '—'}</td>
                  <td className="num">{formatNumber(host.valid_cards)} / {host.cards}<br />{snapshotQuality[host.quality ?? '']}</td>
                  <td>
                    <Meter value={host.vram_pct} label={`${gb(host.used_gb)} / ${gb(host.vram_gb)}`} />
                  </td>
                  <td className="num">{formatPercent(host.util_avg)}</td>
                  <td className="num">{formatNumber(host.tflops, 0)} TFLOPS</td>
                  <td className="muted small">{formatTime(host.collected_at)}<br />{formatTime(host.inventory_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      {data.notes.length > 0 ? (
        <ul className="compute-notes muted small">
          {data.notes.map((note) => <li key={note}>{note}</li>)}
        </ul>
      ) : null}
    </div>
  );
}
