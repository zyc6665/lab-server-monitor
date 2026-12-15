/**
 * Task centre: scheduled jobs, manual triggers, run history and the live
 * per-host collection status.
 */
import { useState } from 'react';
import type { CollectionStatusResponse, TaskRow, TaskRunRow } from '../api-types';
import { formatNumber, formatTime, postJson } from '../bridge';
import { Card, EmptyRow, ErrorBanner, Loading, Pill, StatCard } from '../components';
import { usePolled } from '../usePoll';

interface TasksResponse {
  tasks: TaskRow[];
}

interface RunsResponse {
  task: string;
  runs: TaskRunRow[];
}

export function TasksView(): React.JSX.Element {
  const { data, error, loading, reload } = usePolled<TasksResponse>('/api/system/tasks', 15_000);
  const [notice, setNotice] = useState<string | null>(null);
  const [openTask, setOpenTask] = useState<string | null>(null);
  const [busyTask, setBusyTask] = useState<string | null>(null);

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

  const tasks = data?.tasks ?? [];
  const failed = tasks.filter(task => task.last_ok === false).length;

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
          <button type="button" className="btn-secondary" onClick={reload}>刷新</button>
        </div>
      </div>

      {error ? <ErrorBanner message={error} onRetry={reload} /> : null}

      {data && <div className="stat-grid">
        <StatCard label="定时任务" value={String(tasks.length)} />
        <StatCard label="运行中" value={String(tasks.filter(task => task.running).length)} />
        <StatCard label="上次成功" value={String(tasks.filter(task => task.last_ok === true).length)} tone="ok" />
        <StatCard label="上次失败" value={String(failed)} tone={failed ? 'danger' : 'default'} />
      </div>}
      <Card title="定时任务" hint={`${tasks.length} 项`}>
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
                  <EmptyRow colSpan={8} text="没有已注册的定时任务" />
                ) : (
                  tasks.map((task) => (
                    <tr key={task.name}>
                      <td className="cell-strong">{task.name}</td>
                      <td className="cell-muted">{task.schedule ?? '—'}</td>
                      <td>
                        {task.running ? (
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
                      <td className="cell-muted">{formatTime(task.next_run_at)}</td>
                      <td className="cell-muted">{task.failure_count ?? 0}</td>
                      <td className="cell-actions">
                        <button
                          type="button"
                          className="btn-secondary"
                          disabled={busyTask === task.name || Boolean(task.running)}
                          onClick={() => void runNow(task.name)}
                        >
                          {busyTask === task.name ? '触发中…' : '立即运行'}
                        </button>
                        <button
                          type="button"
                          className="btn-link"
                          onClick={() => setOpenTask(openTask === task.name ? null : task.name)}
                        >
                          {openTask === task.name ? '收起记录' : '运行记录'}
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
      </Card>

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
                        <Pill
                          text={status.state === 'running' ? '采集中' : status.state === 'ok' ? '成功' : '失败'}
                          tone={status.state === 'running' ? 'warn' : status.state === 'ok' ? 'ok' : 'danger'}
                        />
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
