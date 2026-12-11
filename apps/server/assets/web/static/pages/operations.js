/**
 * Operation center: poll `/api/operations` and render the admin triage view.
 * All strings are inserted with textContent; the page never builds HTML from
 * server data.
 */
import { fetchJson } from '../lib/api.js';
import { failToast } from '../lib/ui.js';
import { formatRelative, formatStamp } from '../lib/format.js';

const REFRESH_MS = 30000;

const el = (id) => document.getElementById(id);

/** Set the text of an element when it exists. */
function setText(id, value) {
  const node = el(id);
  if (node) node.textContent = value;
}

/** A `<td>` with text and optional class/title. */
function cell(text, className, title) {
  const td = document.createElement('td');
  if (className) td.className = className;
  td.textContent = text == null || text === '' ? '—' : String(text);
  if (title) td.title = String(title);
  return td;
}

/** Empty table row spanning `columns`. */
function emptyRow(text, columns) {
  const tr = document.createElement('tr');
  const td = document.createElement('td');
  td.colSpan = columns;
  td.className = 'empty';
  td.textContent = text;
  tr.appendChild(td);
  return tr;
}

/** Label for alert severity. */
function severityLabel(value) {
  const key = String(value || '').toLowerCase();
  if (key === 'critical') return '严重';
  if (key === 'warning') return '警告';
  if (key === 'info') return '提示';
  return value || '—';
}

/** CSS class for severity. */
function severityClass(value) {
  const key = String(value || '').toLowerCase();
  if (key === 'critical') return 'ops-sev-critical';
  if (key === 'warning') return 'ops-sev-warning';
  return 'ops-sev-ok';
}

/** Render summary cards. */
function renderSummary(data) {
  const summary = data.summary || {};
  setText('ops-alerts-active', summary.alerts_active == null ? '—' : String(summary.alerts_active));
  setText('ops-alerts-foot', `未指派 ${summary.alerts_unassigned || 0} · 超 SLA ${summary.alerts_overdue || 0}`);
  setText('ops-tasks-failed', String((summary.tasks_failed || 0) + (summary.tasks_overdue || 0)));
  setText('ops-tasks-foot', `失败 ${summary.tasks_failed || 0} · 过期 ${summary.tasks_overdue || 0}`);
  setText('ops-links-pending', String((summary.links_conflict || 0) + (summary.links_unmatched || 0)));
  setText('ops-links-foot', `冲突 ${summary.links_conflict || 0} · 未匹配 ${summary.links_unmatched || 0} · 无平台账号 ${summary.members_without_login || 0}`);
  setText('ops-disk-risk', String((summary.disk_warning || 0) + (summary.disk_critical || 0)));
  setText('ops-disk-foot', `warning ${summary.disk_warning || 0} · critical ${summary.disk_critical || 0}`);
}

/** Render the active-alert table. */
function renderAlerts(data) {
  const body = el('ops-alert-rows');
  if (!body) return;
  body.replaceChildren();
  const items = (data.alerts && data.alerts.items) || [];
  if (items.length === 0) {
    body.appendChild(emptyRow('没有待处理告警', 5));
    return;
  }
  for (const item of items) {
    const tr = document.createElement('tr');
    tr.appendChild(cell(severityLabel(item.severity), severityClass(item.severity)));
    tr.appendChild(cell(item.title || '未命名告警', '', item.title || ''));
    tr.appendChild(cell(item.host || '—'));
    tr.appendChild(cell(item.assignee || '未指派'));
    tr.appendChild(cell(formatRelative(item.created_at), '', formatStamp(item.created_at)));
    body.appendChild(tr);
  }
}

/** Render the task table. */
function renderTasks(data) {
  const body = el('ops-task-rows');
  if (!body) return;
  body.replaceChildren();
  const items = (data.tasks && data.tasks.items) || [];
  if (items.length === 0) {
    body.appendChild(emptyRow('任务运行正常', 4));
    return;
  }
  for (const item of items) {
    const failed = item.last_ok === false;
    const tr = document.createElement('tr');
    tr.appendChild(cell(item.name));
    tr.appendChild(cell(failed ? '失败' : '已过期', failed ? 'ops-sev-critical' : 'ops-sev-warning'));
    tr.appendChild(cell(item.last_error || '—', '', item.last_error || ''));
    tr.appendChild(cell(item.next_run_at ? formatStamp(item.next_run_at) : '—'));
    body.appendChild(tr);
  }
}

/** Render the account-link table and summary. */
function renderAccounts(data) {
  const accounts = data.accounts || {};
  setText(
    'ops-account-summary',
    `匹配冲突 ${accounts.conflict_count || 0} 个 · 未匹配 ${accounts.unmatched_count || 0} 个`,
  );
  setText(
    'ops-members-without-login',
    accounts.members_without_login
      ? `还有 ${accounts.members_without_login} 位启用成员没有平台登录账号，可在“用户与权限”中批量创建。`
      : '',
  );
  const body = el('ops-link-rows');
  if (!body) return;
  body.replaceChildren();
  const items = [...(accounts.conflicts || []), ...(accounts.unmatched || [])];
  if (items.length === 0) {
    body.appendChild(emptyRow('没有待确认的账号匹配', 4));
    return;
  }
  for (const item of items) {
    trAppend(body, [
      cell(item.status === 'conflict' ? '冲突' : '未匹配', item.status === 'conflict' ? 'ops-sev-critical' : 'ops-sev-warning'),
      cell(item.host),
      cell(item.username),
      cell(item.member_name || '—'),
    ]);
  }
}

/** Append a prebuilt row. */
function trAppend(body, cells) {
  const tr = document.createElement('tr');
  for (const td of cells) tr.appendChild(td);
  body.appendChild(tr);
}

/** Render disk-risk hosts. */
function renderDisk(data) {
  const body = el('ops-disk-rows');
  if (!body) return;
  body.replaceChildren();
  const hosts = (data.disk && data.disk.hosts) || [];
  if (hosts.length === 0) {
    body.appendChild(emptyRow('暂无磁盘风险', 5));
    return;
  }
  for (const host of hosts) {
    trAppend(body, [
      cell(host.host),
      cell(host.status, host.status === 'critical' ? 'ops-sev-critical' : 'ops-sev-warning'),
      cell(host.warning || 0),
      cell(host.critical || 0),
      cell(formatRelative(host.collected_at), '', formatStamp(host.collected_at)),
    ]);
  }
}

/** Merge audit + user-operation rows into one recent-activity table. */
function renderRecent(data) {
  const body = el('ops-activity-rows');
  if (!body) return;
  body.replaceChildren();
  const entries = [];
  for (const item of (data.recent && data.recent.audit) || []) {
    entries.push({
      at: item.at,
      type: '审计',
      actor: item.actor || '—',
      text: `${item.action || ''}${item.target ? ' · ' + item.target : ''}`,
      result: item.result || '—',
      ok: item.result !== 'error',
    });
  }
  for (const item of (data.recent && data.recent.user_operations) || []) {
    entries.push({
      at: item.finished_at || item.created_at,
      type: '账号操作',
      actor: item.actor || '—',
      text: `${item.operation || ''} · ${item.host_name || ''}/${item.account || ''}`,
      result: item.status || '—',
      ok: item.status === 'success',
    });
  }
  entries.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
  if (entries.length === 0) {
    body.appendChild(emptyRow('暂无最近活动', 5));
    return;
  }
  for (const entry of entries.slice(0, 12)) {
    trAppend(body, [
      cell(formatRelative(entry.at), '', formatStamp(entry.at)),
      cell(entry.type),
      cell(entry.actor),
      cell(entry.text, '', entry.text),
      cell(entry.result, entry.ok ? 'ops-sev-ok' : 'ops-sev-critical'),
    ]);
  }
}

/** Load and render the whole page. */
async function refresh() {
  const data = await fetchJson('/api/operations');
  if (!data) {
    failToast('操作中心加载失败');
    return;
  }
  renderSummary(data);
  renderAlerts(data);
  renderTasks(data);
  renderAccounts(data);
  renderDisk(data);
  renderRecent(data);
  setText('ops-updated', '更新于 ' + formatStamp(data.generated_at));
}

const refreshButton = el('ops-refresh');
if (refreshButton) {
  refreshButton.addEventListener('click', function () {
    refreshButton.disabled = true;
    refresh().finally(function () { refreshButton.disabled = false; });
  });
}

refresh();
setInterval(refresh, REFRESH_MS);
