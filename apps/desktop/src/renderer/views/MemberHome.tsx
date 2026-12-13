/** Member home: only this member's accounts, usage and account issues. */
import { AlertTriangle, HardDrive, RefreshCw, Server } from 'lucide-react';
import { ExportButton } from './ExportButton';
import { formatBytes, formatNumber, formatTime } from '../bridge';
import { LaunchProgress } from './LoginView';
import { ErrorBanner } from '../components';
import { usePolled } from '../usePoll';
import {
  DashBadge,
  DashEmpty,
  DashPanel,
  DashRow,
  DashSection,
  DashStat,
  type DashTone,
} from './DashboardParts';

interface MemberAccount {
  state: string;
  issues: string[];
  home_size_bytes: number | null;
  data_size_bytes: number | null;
  username?: string;
}

interface MemberHost {
  name: string;
  address: string | null;
  status: string;
  last_scan_at: string | null;
  last_error: string | null;
  account: MemberAccount;
}

interface MySummaryPayload {
  mode: string;
  member: string;
  member_id: number | null;
  hosts: MemberHost[];
  summary: {
    hosts: number;
    present: number;
    missing: number;
    issues: number;
    host_errors: number;
    home_bytes: number;
    data_bytes: number;
  };
}

const STATE_LABEL: Record<string, string> = {
  present: '正常',
  missing: '缺失',
  error: '异常',
};

/** Account state → dashboard tone. */
function stateTone(state: string, issues: string[]): DashTone {
  if (state === 'present' && issues.length === 0) return 'ok';
  if (state === 'missing') return 'danger';
  if (state === 'present') return 'warn';
  return 'muted';
}

export function MemberHome(props: {
  identity: { username: string };
  onOpenHost?(name: string): void;
}): React.JSX.Element {
  const { data, error, loading, reload } = usePolled<MySummaryPayload>('/api/my/summary');
  const hosts = data?.hosts ?? [];
  const summary = data?.summary;

  const openHost = (name: string): void => props.onOpenHost?.(name);
  const reminders = hosts.filter(
    (host) => host.account.state !== 'present' || (host.account.issues ?? []).length > 0,
  );
  const totalBytes = (summary?.home_bytes ?? 0) + (summary?.data_bytes ?? 0);

  if (!data) return error
    ? <ErrorBanner message={error} onRetry={reload} />
    : <div className="ll-content"><LaunchProgress message="正在同步工作台…" /></div>;

  return (
    <div className="ll-dash">
      <header className="ll-dash-head">
        <div>
          <h1>{data?.member ? `${data.member}的服务器` : '我的服务器'}</h1>
          <p className="ll-dash-sub">账号状态与存储用量 · 每 30 秒刷新</p>
        </div>
        <div className="ll-dash-actions">
          <ExportButton kind="mine" label="导出 CSV" />
          <button type="button" className="ll-dash-btn primary" onClick={reload}>
            <RefreshCw size={15} strokeWidth={2} />
            刷新
          </button>
        </div>
      </header>

      {error ? <ErrorBanner message={error} onRetry={reload} /> : null}

      <div className="ll-dash-stats">
        <DashStat
          icon={Server}
          label="我的主机"
          value={formatNumber(summary?.hosts)}
          foot={summary ? `正常 ${summary.present} · 缺失 ${summary.missing}` : undefined}
          tone={(summary?.missing ?? 0) > 0 ? 'danger' : 'ok'}
        />
        <DashStat
          icon={AlertTriangle}
          label="账号异常"
          value={formatNumber(summary?.issues)}
          foot={summary ? `采集失败 ${summary.host_errors} 台` : undefined}
          tone={(summary?.issues ?? 0) > 0 ? 'warn' : 'ok'}
        />
        <DashStat
          icon={HardDrive}
          label="存储占用"
          value={formatBytes(summary ? totalBytes : null)}
          foot={summary ? `家目录 ${formatBytes(summary.home_bytes)} · /data ${formatBytes(summary.data_bytes)}` : undefined}
          tone="accent"
        />
      </div>

      <DashSection title="需要关注" hint={!loading && data ? `${reminders.length} 台` : undefined}>
        <DashPanel>
          {reminders.length === 0 ? (
            <DashEmpty text="暂无账号异常" />
          ) : (
            reminders.map((host) => {
              const issues = host.account.issues ?? [];
              const tone = stateTone(host.account.state, issues);
              const stateLabel = STATE_LABEL[host.account.state] ?? host.account.state ?? '未知';
              return (
                <DashRow
                  key={`rem-${host.name}`}
                  icon={AlertTriangle}
                  tone={tone}
                  title={host.name}
                  subtitle={issues.length > 0 ? issues.join('、') : `账号状态：${stateLabel}`}
                  subtitleError={issues.length > 0}
                  meta={<DashBadge text={stateLabel} tone={tone} />}
                  onClick={props.onOpenHost ? () => openHost(host.name) : undefined}
                />
              );
            })
          )}
        </DashPanel>
      </DashSection>

      <DashSection title="我的主机" hint={`${hosts.length} 台`}>
        <DashPanel>
          {hosts.length === 0 ? (
            <DashEmpty text="还没有为你的账号绑定主机，请联系管理员" tone="muted" icon={Server} />
          ) : (
            hosts.map((host) => {
              const issues = host.account.issues ?? [];
              const tone = stateTone(host.account.state, issues);
              const stateLabel = STATE_LABEL[host.account.state] ?? host.account.state ?? '未知';
              return (
                <DashRow
                  key={host.name}
                  icon={Server}
                  tone={tone}
                  title={host.name}
                  subtitle={`${host.address ?? '—'} · 家目录 ${formatBytes(host.account.home_size_bytes)} · /data ${formatBytes(host.account.data_size_bytes)}`}
                  meta={
                    <span className="ll-dash-member-meta">
                      <DashBadge text={stateLabel} tone={tone} />
                      <span className="ll-dash-row-end">{formatTime(host.last_scan_at)}</span>
                    </span>
                  }
                  onClick={props.onOpenHost ? () => openHost(host.name) : undefined}
                />
              );
            })
          )}
        </DashPanel>
      </DashSection>
    </div>
  );
}
