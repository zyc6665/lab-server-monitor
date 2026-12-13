/** Fleet GPU capacity: totals, per-model, per-user and per-host breakdowns. */
import { Card, EmptyRow, ErrorBanner, Loading, Meter, StatCard } from '../components';
import { formatBytes, formatNumber, formatPercent, formatTime } from '../bridge';
import { usePolled } from '../usePoll';

interface ComputeModel {
  key: string;
  label: string;
  tier: string;
  tier_label: string;
  cards: number;
  vram_gb: number;
  used_gb: number;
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

interface ComputeHost {
  name: string;
  address?: string | null;
  group?: string | null;
  cards: number;
  used_gb: number;
  vram_gb: number;
  vram_pct: number;
  util_avg: number;
  tflops: number;
  collected_at?: string | null;
  idle?: boolean;
}

interface ComputePayload {
  totals: {
    cards: number;
    vram_gb: number;
    used_gb: number;
    tflops: number;
    free_gb: number;
    vram_pct: number;
    pf16: number;
    bandwidth_gbs: number;
  };
  models: ComputeModel[];
  hosts: ComputeHost[];
  users: ComputeUser[];
  idle_hosts: string[];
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
  const n = Number(value);
  return Number.isFinite(n) ? `${n.toFixed(n >= 100 ? 0 : 1)} GB` : '—';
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
          <p className="page-sub">显存与利用率取自最近一次采集快照，算力为单卡理论峰值 × 卡数。</p>
        </div>
      </header>

      {error ? <ErrorBanner message={error} onRetry={reload} /> : null}

      <div className="stat-grid">
        <StatCard label="GPU 卡数" value={String(t.cards)} foot={`${data.models.length} 种型号`} />
        <StatCard label="显存占用" value={gb(t.used_gb)} foot={`共 ${gb(t.vram_gb)} · ${formatPercent(t.vram_pct)}`} />
        <StatCard label="FP16 峰值" value={`${formatNumber(t.pf16, 1)} PFLOPS`} foot={`${formatNumber(t.tflops, 0)} TFLOPS`} />
        <StatCard label="空载主机" value={String(data.idle_hosts.length)} tone={data.idle_hosts.length > 0 ? 'warn' : 'default'} foot="有卡但利用率为 0" />
      </div>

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
                  <td>{model.label}</td>
                  <td><span className={`tier-badge tier-${model.tier}`}>{model.tier_label || tierLabel(model.tier)}</span></td>
                  <td className="num">{model.cards}</td>
                  <td className="num">{gb(model.vram_gb)}</td>
                  <td className="num">{gb(model.used_gb)}</td>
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
        <Card title="按用户占用" hint="当前持有显存的进程，按显存合计排序">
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

      <Card title="按主机" hint="条为显存占用，数字为此刻的 GPU 平均利用率">
        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr><th>主机</th><th>分组</th><th className="num">卡数</th><th>显存占用</th><th className="num">利用率</th><th className="num">FP16 峰值</th><th>采集时间</th></tr>
            </thead>
            <tbody>
              {data.hosts.length === 0 ? <EmptyRow colSpan={7} text="还没有 GPU 数据。" /> : null}
              {data.hosts.map((host) => (
                <tr key={host.name} className={host.idle ? 'is-idle' : undefined}>
                  <td>{host.name} <span className="muted small">{host.address ?? ''}</span></td>
                  <td className="muted small">{host.group ?? '—'}</td>
                  <td className="num">{host.cards}</td>
                  <td>
                    <Meter value={host.vram_pct} label={`${gb(host.used_gb)} / ${gb(host.vram_gb)}`} />
                  </td>
                  <td className="num">{formatNumber(host.util_avg, 0)}%</td>
                  <td className="num">{formatNumber(host.tflops, 0)} TFLOPS</td>
                  <td className="muted small">{formatTime(host.collected_at)}</td>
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

/** Bytes helper re-exported for callers that show GPU memory as raw bytes. */
export const formatMemory = formatBytes;
