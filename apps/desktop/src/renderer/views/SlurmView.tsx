/** Read-only Slurm queue: partitions, node states and queued/running jobs. */
import { useEffect, useState } from 'react';
import { Card, EmptyRow, ErrorBanner, Loading, Pill } from '../components';
import { fetchJson } from '../bridge';

interface SlurmNode {
  partition: string;
  availability?: string | null;
  nodes?: number | string | null;
  state?: string | null;
  node_list?: string | null;
}

interface SlurmJob {
  id: string | number;
  user?: string | null;
  partition?: string | null;
  name?: string | null;
  state?: string | null;
  time?: string | null;
  node_list?: string | null;
}

interface SlurmPayload {
  available?: boolean;
  message?: string | null;
  host_name?: string;
  cached?: boolean;
  nodes?: SlurmNode[];
  jobs?: SlurmJob[];
  hosts?: string[];
}

/** Query string for the Slurm endpoint. */
export function slurmPath(host: string): string {
  return host ? `/api/slurm?host=${encodeURIComponent(host)}` : '/api/slurm';
}

export function SlurmView(): React.JSX.Element {
  const [hosts, setHosts] = useState<string[]>([]);
  const [host, setHost] = useState('');
  const [data, setData] = useState<SlurmPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetchJson<SlurmPayload>(slurmPath(host))
      .then((payload) => {
        if (cancelled) return;
        setData(payload);
        if (payload.hosts && hosts.length === 0) setHosts(payload.hosts);
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setData(null);
          setError(cause instanceof Error ? cause.message : 'Slurm 查询失败');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [host, hosts.length, nonce]);

  const nodes = data?.nodes ?? [];
  const jobs = data?.jobs ?? [];

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Slurm 队列</h1>
          <p className="page-sub">只读查看集群分区、节点状态与排队作业；15 秒内复用同一份结果。</p>
        </div>
        <div className="page-actions">
          <label className="field">
            <span>主机</span>
            <select className="text-input" value={host} onChange={(event) => setHost(event.target.value)}>
              {hosts.length === 0 ? <option value="">（无主机）</option> : null}
              {hosts.map((name) => <option key={name} value={name}>{name}</option>)}
            </select>
          </label>
          <button type="button" className="btn-secondary" onClick={() => setNonce((value) => value + 1)}>刷新</button>
        </div>
      </header>

      {loading ? <Loading text="正在通过 SSH 查询 Slurm…" /> : null}
      {error ? <ErrorBanner message={error} /> : null}
      {data && !loading ? (
        <p className="muted small">
          {data.available === false
            ? `无法读取 Slurm：${data.message || '主机未安装 Slurm'}`
            : `主机 ${data.host_name ?? host} · ${data.cached ? '缓存结果' : '刚刚采集'}`}
        </p>
      ) : null}

      <Card title="分区与节点" hint={`${new Set(nodes.map(node => node.partition)).size} 个分区`}>
        <div className="table-scroll">
          <table className="data-table">
            <thead><tr><th>分区</th><th>可用性</th><th>节点数</th><th>状态</th><th>节点列表</th></tr></thead>
            <tbody>
              {nodes.length === 0 ? <EmptyRow colSpan={5} text="没有分区信息。" /> : null}
              {nodes.map((node, index) => (
                <tr key={`${node.partition}-${index}`}>
                  <td>{node.partition}</td>
                  <td><Pill text={node.availability ?? '—'} tone={node.availability === 'up' ? 'ok' : node.availability === 'down' ? 'danger' : 'muted'} /></td>
                  <td className="num">{node.nodes ?? '—'}</td>
                  <td>{node.state ?? '—'}</td>
                  <td className="muted small">{node.node_list ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <Card title="作业队列" hint={`${jobs.length} 个作业`}>
        <div className="table-scroll">
          <table className="data-table">
            <thead><tr><th>作业号</th><th>用户</th><th>分区</th><th>名称</th><th>状态</th><th>已运行</th><th>节点</th></tr></thead>
            <tbody>
              {jobs.length === 0 ? <EmptyRow colSpan={7} text="当前没有排队或运行中的作业。" /> : null}
              {jobs.map((job) => (
                <tr key={String(job.id)}>
                  <td className="mono">{job.id}</td>
                  <td>{job.user ?? '—'}</td>
                  <td>{job.partition ?? '—'}</td>
                  <td>{job.name ?? '—'}</td>
                  <td><Pill text={job.state ?? '—'} tone={job.state === 'R' || job.state === 'RUNNING' ? 'ok' : job.state === 'PD' || job.state === 'PENDING' ? 'warn' : 'muted'} /></td>
                  <td>{job.time ?? '—'}</td>
                  <td className="muted small">{job.node_list ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}
