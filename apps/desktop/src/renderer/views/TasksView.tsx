/**
 * Task centre: scheduled jobs, manual triggers, run history and the live
 * per-host collection status, plus the task settings drawer.
 */
import { useState } from 'react';
import type { CollectionStatusResponse, TaskCatalogResponse, TaskRow, TaskRunRow } from '../api-types';
import { formatNumber, formatTime, postJson } from '../bridge';
import { Card, EmptyRow, ErrorBanner, Loading, Pill, StatCard } from '../components';
import { usePolled } from '../usePoll';
import { TaskSettingsDrawer, groupLabel, scheduleLabel } from './TaskSettingsDrawer';

interface TasksResponse {
  tasks: TaskRow[];
}

interface RunsResponse {
  task: string;
  runs: TaskRunRow[];
}

type FilterGroup = 'all' | 'collect' | 'accounts' | 'alerts' | 'reports' | 'maintenance';

export function collectionBadge(state: string) {
  switch (state) {
    case 'done':
    case 'ok': return { text: '成功', tone: 'ok' } as const;
    case 'pending': return { text: '排队中', tone: 'muted' } as const;
    case 'running': return { text: '采集中', tone: 'warn' } as const;
    case 'error': return { text: '失败', tone: 'danger' } as const;
    default: return { text: '暂无记录', tone: 'muted' } as const;
  }
}

const GROUP_FILTERS: Array<{ value: FilterGroup; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'collect', label: '巡检' },
  { value: 'accounts', label: '账号' },
  { value: 'alerts', label: '告警' },
  { value: 'reports', label: '报表' },
  { value: 'maintenance', label: '维护' },
];

export function TasksView(): React.JSX.Element {
  const { data, error, loading, reload } = usePolled<TasksResponse>('/api/system/tasks', 15_000);
  const catalogQuery = usePolled<TaskCatalogResponse>('/api/system/tasks/config', 30_000);
  const [notice, setNotice] = useState<string | null>(null);
  const [openTask, setOpenTask] = useState<string | null>(null);
  const [busyTask, setBusyTask] = useState<string | null>(null);
  const [filter, setFilter] = useState<FilterGroup>('all');
  const [search, setSearch] = useState('');
  const [settingsTask, setSettingsTask] = useState<string | null>(null);

  async function runNow(name: string): Promise<void> {
    setBusyTask(name);
    setNotice(null);
    try {
      const result = await postJson<{ run_id?: number }>(`/api/system/tasks/${encodeURIComponent(name)}/run`);
      setNotice(`已触发 ${name}${result.run_id ? `（运行 #${result.run_id}）` : ''}`);
      reload();
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : `触发 ${name} 失败`);
    } finally {
      setBusyTask(null);
    }
  }

  const catalog = catalogQuery.data;
  const catalogByName = new Map(catalog?.items.map((item) => [item.name, item]) ?? []);
  const liveByName = new Map((data?.tasks ?? []).map((task) => [task.name, task]));
  // 合并实时调度列表与完整任务目录，确保已停用的任务（如月报、自动备份）也可见且可配置。
  const mergedTasks: Array<{ row: TaskRow; live: boolean }> = [];
  const seen = new Set<string>();
  for (const row of data?.tasks ?? []) {
    mergedTasks.push({ row, live: true });
    seen.add(row.name);
  }
  for (const item of catalog?.items ?? []) {
    if (seen.has(item.name)) continue;
    mergedTasks.push({
      row: {
        name: item.name,
        schedule: item.schedule.label,
        next_run_at: null,
        last_run_at: null,
        last_result: null,
        running: false,
        last_duration_ms: null,
        last_ok: null,
        last_error: null,
        last_finished_at: null,
        run_count: 0,
        failure_count: 0,
      },
      live: false,
    });
  }

  const tasks = mergedTasks.filter(({ row }) => {
    const meta = catalogByName.get(row.name);
    if (filter !== 'all' && meta?.group !== filter) return false;
    if (search) {
      const hay = `${row.name} ${meta?.label ?? ''}`.toLowerCase();
      if (!hay.includes(search.toLowerCase())) return false;
    }
    return true;
  });
  const failed = tasks.filter(({ row }) => row.last_ok === false).length;
  const settingsItem = settingsTask ? (catalogByName.get(settingsTask) ?? null) : null;

  const refreshAll = (): void => {
    reload();
    catalogQuery.reload();
  };

  return (
    <div className="home">
      <div className="home-head">
        <div>
          <h1>任务</h1>
          <p className="home-sub">
            调度状态每 15 秒刷新，主机采集状态每 10 秒刷新
            {notice ? ` ｜ ${notice}` : ''}
          </p>
        </div>
        <div className="home-head-actions">
          <button type="button" className="btn-secondary" onClick={refreshAll}>刷新</button>
        </div>
      </div>

      {error ? <ErrorBanner message={error} onRetry={refreshAll} /> : null}

      {data && <div className="stat-grid">
        <StatCard label="定时任务" value={String(mergedTasks.length)} foot={`${liveByName.size} 项运行调度中`} />
        <StatCard label="运行中" value={String(tasks.filter(({ row }) => row.running).length)} tone={tasks.some(({ row }) => row.running) ? 'warn' : 'default'} />
        <StatCard label="上次成功" value={String(tasks.filter(({ row }) => row.last_ok === true).length)} tone="ok" />
        <StatCard label="上次失败" value={String(failed)} tone={failed ? 'danger' : 'default'} />
      </div>}
      <Card title="定时任务" hint={`${tasks.length} 项 · 英文 ID 可搜索`}>
        <div className="filter-bar">
          <div className="tabs" role="group" aria-label="任务分组">
            {GROUP_FILTERS.map((entry) => (
              <button key={entry.value} type="button" className={`tab ${filter === entry.value ? 'is-active' : ''}`}
                onClick={() => setFilter(entry.value)}>
                {entry.label}
              </button>
            ))}
          </div>
          <label className="task-search">
            <input type="search" className="text-input" placeholder="搜索任务（中文名或英文 ID）" value={search}
              onChange={(event) => setSearch(event.target.value)} aria-label="搜索任务" />
          </label>
        </div>
        {loading && !data ? (
          <Loading />
        ) : (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>任务</th>
                  <th>计划</th>
                  <th>状态</th>
                  <th>上次结果</th>
                  <th>耗时</th>
                  <th>下次运行</th>
                  <th>失败次数</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {tasks.length === 0 ? (
                  <EmptyRow colSpan={8} text="没有匹配的定时任务" />
                ) : (
                  tasks.map(({ row: task, live }) => {
                    const meta = catalogByName.get(task.name);
                    return (
                    <tr key={task.name} className={!live ? 'is-idle' : undefined}>
                      <td className="cell-strong">{meta?.label ?? task.name}<span className="cell-muted"> · {task.name}</span></td>
                      <td className="cell-muted">
                        {meta?.group && <Pill text={groupLabel(meta.group)} tone="muted" />}{' '}
                        <span>{meta ? scheduleLabel(meta.schedule) : (task.schedule ?? '—')}</span>
                      </td>
                      <td>
                        {!live ? (
                          <Pill text={meta?.enabled === false ? '已停用' : '未激活'} tone="muted" />
                        ) : task.running ? (
                          <Pill text="运行中" tone="warn" />
                        ) : task.last_ok === false ? (
                          <Pill text="上次失败" tone="danger" />
                        ) : (
                          <Pill text="空闲" tone="ok" />
                        )}
                      </td>
                      <td className={task.last_ok === false ? 'cell-error' : 'cell-muted'} title={task.last_error ?? ''}>
                        {task.last_ok === false ? task.last_error ?? '失败' : task.last_result ?? '—'}
                      </td>
                      <td className="cell-muted">
                        {task.last_duration_ms === null || task.last_duration_ms === undefined
                          ? '—'
                          : `${formatNumber(task.last_duration_ms)} ms`}
                      </td>
                      <td className="cell-muted">{live ? formatTime(task.next_run_at) : '—'}</td>
                      <td className="cell-muted">{task.failure_count ?? 0}</td>
                      <td className="cell-actions">
                        <button
                          type="button"
                          className="btn-secondary"
                          disabled={!live || busyTask === task.name || Boolean(task.running)}
                          onClick={() => void runNow(task.name)}
                        >
                          {busyTask === task.name ? '触发中…' : '立即运行'}
                        </button>
                        <button
                          type="button"
                          className="btn-link"
                          disabled={!meta}
                          onClick={() => setSettingsTask(settingsTask === task.name ? null : task.name)}
                        >
                          {settingsTask === task.name ? '收起设置' : '设置'}
                        </button>
                        <button
                          type="button"
                          className="btn-link"
                          disabled={!live}
                          onClick={() => setOpenTask(openTask === task.name ? null : task.name)}
                        >
                          {openTask === task.name ? '收起记录' : '运行记录'}
                        </button>
                      </td>
                    </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {settingsTask !== null && settingsItem && catalog ? (
        <TaskSettingsDrawer
          key={settingsItem.name}
          item={settingsItem}
          revision={catalog.revision}
          timezone={catalog.timezone}
          onSave={refreshAll}
          onClose={() => setSettingsTask(null)}
        />
      ) : null}

      {openTask !== null ? <TaskRuns task={openTask} /> : null}

      <CollectionStatus />
    </div>
  );
}

function TaskRuns(props: { task: string }): React.JSX.Element {
  const { data, error, loading } = usePolled<RunsResponse>(
    `/api/system/tasks/${encodeURIComponent(props.task)}/runs?limit=20`,
    30_000,
  );
  return (
    <Card title={`运行记录 · ${props.task}`} hint="最近 20 次">
      {error ? <ErrorBanner message={error} /> : null}
      {loading && !data ? (
        <Loading />
      ) : (
        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr><th>#</th><th>触发</th><th>开始</th><th>结束</th><th>状态</th><th>耗时</th><th>错误</th></tr>
            </thead>
            <tbody>
              {(data?.runs ?? []).length === 0 ? (
                <EmptyRow colSpan={7} text="还没有运行记录" />
              ) : (
                (data?.runs ?? []).map((run) => (
                  <tr key={run.id}>
                    <td className="cell-muted">{run.id}</td>
                    <td className="cell-muted">{run.trigger ?? '—'}</td>
                    <td className="cell-muted">{formatTime(run.started_at)}</td>
                    <td className="cell-muted">{formatTime(run.finished_at)}</td>
                    <td>
                      <Pill text={run.status === 'ok' ? '成功' : run.status === 'running' ? '运行中' : run.status === 'error' && !run.finished_at ? '已中断' : run.status === 'error' ? '失败' : run.status ?? '—'} tone={run.status === 'ok' ? 'ok' : run.status === 'error' ? 'danger' : 'muted'} />
                    </td>
                    <td className="cell-muted">{run.duration_ms === null || run.duration_ms === undefined ? '—' : `${formatNumber(run.duration_ms)} ms`}</td>
                    <td className={run.error ? 'cell-error' : 'cell-muted'} title={run.error ?? ''}>{run.error ?? '—'}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

function CollectionStatus(): React.JSX.Element {
  const { data, error, loading } = usePolled<CollectionStatusResponse>('/api/settings/hosts/collection-status', 10_000);

  const statuses = data?.statuses ?? {};
  const names = Object.keys(statuses).sort();
  return (
    <Card title="采集状态" hint={`${names.length} 台主机 · 每 10 秒刷新`}>
      {error ? <ErrorBanner message={error} /> : null}
      {loading && !data ? (
        <Loading />
      ) : (
        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr><th>主机</th><th>状态</th><th>开始</th><th>结束</th><th>错误</th></tr>
            </thead>
            <tbody>
              {names.length === 0 ? (
                <EmptyRow colSpan={5} text="还没有采集记录" />
              ) : (
                names.map((name) => {
                  const status = statuses[name];
                  return (
                    <tr key={name}>
                      <td className="cell-strong">{name}</td>
                      <td>
                        <Pill {...collectionBadge(status.state)} />
                      </td>
                      <td className="cell-muted">{formatTime(status.started_at)}</td>
                      <td className="cell-muted">{formatTime(status.finished_at)}</td>
                      <td className={status.error ? 'cell-error' : 'cell-muted'}>{status.error ?? '—'}</td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
