/**
 * Alerts page enhancements (Track C, P1-3).
 *
 * `app.js` owns the alert list rendering, filtering and per-alert ack/silence.
 * This module layers three things on top without touching that monolith:
 *
 *   1. a bulk-action bar (server-side render) that reflects the checkbox
 *      selection and posts `/api/alerts/bulk/silence`;
 *   2. a delivery-failure indicator per alert plus a 「重发失败通道」 button
 *      backed by `GET /api/alerts/delivery-failures` and
 *      `POST /api/alerts/:id/resend`;
 *   3. a MutationObserver so the decorations survive the 30s table rebuild
 *      performed by `buildAlertRow`.
 *
 * No `innerHTML`: every node is built with `createElement`/`textContent`.
 */
import { fetchJson } from '../lib/api.js';
import { failToast, showToast, servermonitorConfirm } from '../lib/ui.js';

const BULK_HOURS_MIN = 1;
const BULK_HOURS_MAX = 720;
const FAILURE_REFRESH_MS = 30000;

/** alert id -> { count, channels: string[] } */
const failuresByAlert = new Map();

function intAttr(node, name) {
  if (!node || typeof node.getAttribute !== 'function') { return null; }
  const raw = node.getAttribute(name);
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : null;
}

/** Checked alert ids in the current table, in DOM order. */
function selectedAlertIds() {
  const ids = [];
  const nodes = document.querySelectorAll('#alerts-body .alert-select:checked');
  nodes.forEach(function (node) {
    const id = intAttr(node, 'data-alert-id');
    if (id !== null && ids.indexOf(id) === -1) { ids.push(id); }
  });
  return ids;
}

/** Ask app.js to refresh, falling back to a reload outside the dashboard. */
function refreshPage() {
  const actions = window.serverMonitorActions;
  if (actions && typeof actions.refresh === 'function') {
    actions.refresh();
    return;
  }
  window.location.reload();
}

function syncBulkBar() {
  const bar = document.getElementById('alert-bulk-bar');
  const count = document.getElementById('alert-bulk-count');
  const ack = document.getElementById('alert-bulk-ack');
  const silence = document.getElementById('alert-bulk-silence');
  const total = selectedAlertIds().length;
  if (count) { count.textContent = String(total); }
  if (bar) { bar.hidden = total === 0; }
  if (ack) { ack.disabled = total === 0; }
  if (silence) { silence.disabled = total === 0; }
}

/** Rebuilds the per-alert delivery-failure decorations from the cached map. */
function decorateRow(row) {
  const alertId = intAttr(row, 'data-alert-row');
  const actions = row.querySelector('.alert-actions');
  if (alertId === null || !actions) { return; }
  const info = failuresByAlert.get(alertId);
  const existing = actions.querySelector('.delivery-failure');
  if (!info) {
    if (existing) { existing.remove(); }
    return;
  }
  if (existing) {
    const badge = existing.querySelector('.delivery-failure-badge');
    if (badge) { badge.textContent = '通道失败 ' + info.count; }
    existing.setAttribute('title', info.channels.join('、'));
    return;
  }
  const wrap = document.createElement('span');
  wrap.className = 'delivery-failure';
  wrap.setAttribute('title', info.channels.join('、'));
  const badge = document.createElement('span');
  badge.className = 'delivery-failure-badge muted';
  badge.textContent = '通道失败 ' + info.count;
  wrap.appendChild(badge);
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'resend-btn btn-link';
  button.setAttribute('data-alert-id', String(alertId));
  button.textContent = '重发失败通道';
  wrap.appendChild(button);
  actions.appendChild(wrap);
}

function decorateAll() {
  const rows = document.querySelectorAll('#alerts-body tr[data-alert-row]');
  rows.forEach(decorateRow);
}

/** Fetches the failure ledger and repaints indicators. */
function loadFailures() {
  return fetchJson('/api/alerts/delivery-failures').then(function (data) {
    failuresByAlert.clear();
    if (data && Array.isArray(data.failures)) {
      data.failures.forEach(function (failure) {
        const alertId = Number(failure.alertId);
        if (!Number.isInteger(alertId) || alertId <= 0) { return; }
        let info = failuresByAlert.get(alertId);
        if (!info) {
          info = { count: 0, channels: [] };
          failuresByAlert.set(alertId, info);
        }
        info.count += 1;
        if (failure.channel && info.channels.indexOf(failure.channel) === -1) {
          info.channels.push(failure.channel);
        }
      });
    }
    decorateAll();
  }).catch(function () {
    // Failure visibility is best-effort; never break the page.
  });
}

function bulkSilence(button) {
  const ids = selectedAlertIds();
  if (ids.length === 0) { return; }
  const input = document.getElementById('alert-bulk-hours');
  const hours = input ? Number(input.value) : NaN;
  if (!Number.isInteger(hours) || hours < BULK_HOURS_MIN || hours > BULK_HOURS_MAX) {
    showToast('静默时长需为 ' + BULK_HOURS_MIN + '-' + BULK_HOURS_MAX + ' 小时', 'error');
    return;
  }
  servermonitorConfirm({
    message: '确认静默所选 ' + ids.length + ' 条告警对应主机 ' + hours + ' 小时？',
    confirmLabel: '开始静默',
  }).then(function (ok) {
    if (!ok) { return; }
    button.disabled = true;
    return fetchJson('/api/alerts/bulk/silence', {
      method: 'POST',
      body: JSON.stringify({ ids: ids, hours: hours }),
    }).then(function (data) {
      button.disabled = false;
      if (!data || data.ok !== true) {
        failToast('批量静默失败');
        return;
      }
      showToast('已静默 ' + String(data.silenced || ids.length) + ' 条告警', 'success');
      refreshPage();
    }).catch(function () {
      button.disabled = false;
      failToast('批量静默失败');
    });
  });
}

function resendAlert(alertId) {
  fetchJson('/api/alerts/' + String(alertId) + '/resend', {
    method: 'POST',
    body: JSON.stringify({}),
  }).then(function (data) {
    if (!data || data.ok !== true) {
      failToast('重发失败');
      return;
    }
    const resent = Array.isArray(data.resent) ? data.resent : [];
    if (resent.length === 0) {
      showToast('没有失败的通道需要重发', 'info');
    } else {
      showToast('已重发：' + resent.join('、'), 'success');
    }
    return loadFailures().then(refreshPage);
  }).catch(function () {
    failToast('重发失败');
  });
}

const MAINTENANCE_MAX_DAYS = 30;

function formatLocal(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value || '') : date.toLocaleString();
}

function renderMaintenance(silences) {
  const list = document.getElementById('maintenance-list');
  if (!list) { return; }
  list.textContent = '';
  if (!silences.length) {
    const empty = document.createElement('li');
    empty.className = 'muted';
    empty.textContent = '当前没有活动维护窗口。';
    list.appendChild(empty);
    return;
  }
  silences.forEach(function (silence) {
    const item = document.createElement('li');
    const text = document.createElement('div');
    const title = document.createElement('div');
    const scope = silence.scope_type === 'all'
      ? '全部主机'
      : (silence.scope_type === 'group' ? '分组 ' : '主机 ') + String(silence.scope || '');
    title.textContent = scope + ' · ' + String(silence.reason || '维护');
    const meta = document.createElement('div');
    meta.className = 'maintenance-meta';
    meta.textContent = '至 ' + formatLocal(silence.ends_at);
    text.appendChild(title);
    text.appendChild(meta);
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'btn-secondary';
    remove.textContent = '结束';
    remove.addEventListener('click', function () {
      fetchJson('/api/alerts/maintenance/' + String(silence.id), { method: 'DELETE' }).then(function (data) {
        if (!data) { failToast('结束维护窗口失败'); return; }
        showToast('已结束维护窗口', 'success');
        loadMaintenance();
      });
    });
    item.appendChild(text);
    item.appendChild(remove);
    list.appendChild(item);
  });
}

function loadMaintenance() {
  fetchJson('/api/settings/silences?active_only=1').then(function (data) {
    renderMaintenance(data && Array.isArray(data.silences) ? data.silences : []);
  });
}

function initMaintenance() {
  const dialog = document.getElementById('maintenance-dialog');
  const open = document.getElementById('maintenance-open');
  if (!dialog || !open) { return; }
  const scopeType = document.getElementById('maintenance-scope-type');
  const scopeField = document.getElementById('maintenance-scope-field');
  const scope = document.getElementById('maintenance-scope');
  const start = document.getElementById('maintenance-start');
  const end = document.getElementById('maintenance-end');
  const reason = document.getElementById('maintenance-reason');

  function resetTimes() {
    const now = new Date();
    const later = new Date(now.getTime() + 2 * 3600 * 1000);
    function localInput(date) {
      const pad = function (value) { return String(value).padStart(2, '0'); };
      return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
        + 'T' + pad(date.getHours()) + ':' + pad(date.getMinutes());
    }
    start.value = localInput(now);
    end.value = localInput(later);
  }

  open.addEventListener('click', function () {
    resetTimes();
    dialog.showModal();
  });
  document.getElementById('maintenance-cancel').addEventListener('click', function () {
    dialog.close();
  });
  scopeType.addEventListener('change', function () {
    scopeField.hidden = scopeType.value === 'all';
  });

  document.getElementById('maintenance-confirm').addEventListener('click', function () {
    const kind = scopeType.value;
    const startsAt = start.value ? new Date(start.value) : null;
    const endsAt = end.value ? new Date(end.value) : null;
    const text = reason.value.trim();
    const target = scope.value.trim();
    if (kind !== 'all' && !target) { showToast('请填写主机名或分组名', 'error'); return; }
    if (!startsAt || !endsAt || Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime())) {
      showToast('请填写有效的开始和结束时间', 'error');
      return;
    }
    if (endsAt.getTime() <= startsAt.getTime()) { showToast('结束时间必须晚于开始时间', 'error'); return; }
    if (endsAt.getTime() - startsAt.getTime() > MAINTENANCE_MAX_DAYS * 86400000) {
      showToast('维护窗口最长 ' + String(MAINTENANCE_MAX_DAYS) + ' 天', 'error');
      return;
    }
    if (!text) { showToast('请填写维护原因', 'error'); return; }
    fetchJson('/api/alerts/maintenance', {
      method: 'POST',
      body: JSON.stringify({
        scope_type: kind,
        scope: kind === 'all' ? null : target,
        reason: text,
        starts_at: startsAt.toISOString(),
        ends_at: endsAt.toISOString(),
      }),
    }).then(function (data) {
      if (!data) { failToast('创建维护窗口失败'); return; }
      dialog.close();
      showToast('维护窗口已创建', 'success');
      loadMaintenance();
    });
  });

  loadMaintenance();
}

function bind() {
  const silenceButton = document.getElementById('alert-bulk-silence');
  if (silenceButton) {
    silenceButton.addEventListener('click', function () { bulkSilence(silenceButton); });
  }

  // Selection changes (individual checkboxes fire `change`, select-all is
  // managed by app.js; re-sync on the next tick to observe its writes).
  document.addEventListener('change', function (event) {
    const target = event.target;
    if (target && target.classList && target.classList.contains('alert-select')) {
      syncBulkBar();
    }
  });
  const selectAll = document.getElementById('alert-select-all');
  if (selectAll) {
    selectAll.addEventListener('click', function () {
      window.setTimeout(syncBulkBar, 0);
    });
  }

  // Resend delegation (rows are rebuilt by app.js, so bind on the document).
  document.addEventListener('click', function (event) {
    const target = event.target;
    if (target && target.classList && target.classList.contains('resend-btn')) {
      const alertId = intAttr(target, 'data-alert-id');
      if (alertId !== null) { resendAlert(alertId); }
    }
  });

  const tbody = document.getElementById('alerts-body');
  if (tbody && typeof MutationObserver === 'function') {
    const observer = new MutationObserver(function () {
      syncBulkBar();
      decorateAll();
    });
    observer.observe(tbody, { childList: true, subtree: true });
  }

  syncBulkBar();
  loadFailures();
  initMaintenance();
  initAlertDetail();
  window.setInterval(loadFailures, FAILURE_REFRESH_MS);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bind);
} else {
  bind();
}

// --- Alert detail drawer ---------------------------------------------------

let detailAlertId = null;

function detailNode(id) {
  return document.getElementById(id);
}

function renderTimeline(entries) {
  const list = detailNode('alert-detail-timeline');
  if (!list) { return; }
  while (list.firstChild) { list.removeChild(list.firstChild); }
  if (!Array.isArray(entries) || entries.length === 0) {
    const item = document.createElement('li');
    item.className = 'muted';
    item.textContent = '暂无轨迹';
    list.appendChild(item);
    return;
  }
  entries.forEach(function (entry) {
    const item = document.createElement('li');
    const at = document.createElement('span');
    at.className = 'mono';
    at.textContent = String(entry.at || '');
    const text = document.createElement('span');
    text.textContent = ' ' + String(entry.kind || '') + (entry.actor ? ' · ' + entry.actor : '') +
      (entry.detail ? ' · ' + entry.detail : '');
    item.appendChild(at);
    item.appendChild(text);
    list.appendChild(item);
  });
}

function renderChart(series) {
  const line = detailNode('alert-detail-line');
  const empty = detailNode('alert-detail-chart-empty');
  if (!line || !empty) { return; }
  const values = (Array.isArray(series) ? series : [])
    .map(function (point) { return Number(point.cpu); })
    .filter(function (value) { return Number.isFinite(value); });
  empty.hidden = values.length > 0;
  if (values.length === 0) {
    line.setAttribute('points', '');
    return;
  }
  const points = values.map(function (value, index) {
    const x = values.length === 1 ? 300 : (index / (values.length - 1)) * 600;
    const y = 116 - Math.max(0, Math.min(100, value)) * 1.12;
    return x.toFixed(1) + ',' + y.toFixed(1);
  });
  line.setAttribute('points', points.join(' '));
}

function renderDetail(payload) {
  const alert = payload && payload.alert ? payload.alert : {};
  detailNode('alert-detail-title').textContent = String(alert.title || '告警详情');
  detailNode('alert-detail-meta').textContent = [
    alert.host_name || '', alert.category || '', alert.severity || '',
    alert.status || '', alert.created_at || '',
  ].filter(Boolean).join(' · ');
  detailNode('alert-detail-message').textContent = String(alert.message || '');
  const snapshot = detailNode('alert-detail-snapshot');
  while (snapshot.firstChild) { snapshot.removeChild(snapshot.firstChild); }
  if (payload && payload.point) {
    ['cpu', 'memory', 'disk', 'gpu_util', 'temperature'].forEach(function (key) {
      if (payload.point[key] === null || payload.point[key] === undefined) { return; }
      const chip = document.createElement('span');
      chip.className = 'alert-detail-chip';
      chip.textContent = key + ': ' + String(payload.point[key]);
      snapshot.appendChild(chip);
    });
  }
  renderChart(payload ? payload.series : []);
  renderTimeline(payload ? payload.timeline : []);
  detailNode('alert-detail-assignee').value = alert.assignee || '';
  detailNode('alert-detail-note').value = alert.note || '';
}

async function openAlertDetail(alertId) {
  const dialog = detailNode('alert-detail');
  if (!dialog || !alertId) { return; }
  detailAlertId = alertId;
  renderDetail(null);
  if (typeof dialog.showModal === 'function') { dialog.showModal(); }
  else { dialog.setAttribute('open', 'open'); }
  const payload = await fetchJson('/api/alerts/' + alertId + '/context');
  if (payload && detailAlertId === alertId) { renderDetail(payload); }
}

function closeAlertDetail() {
  const dialog = detailNode('alert-detail');
  detailAlertId = null;
  if (dialog && typeof dialog.close === 'function') { dialog.close(); }
  else if (dialog) { dialog.removeAttribute('open'); }
}

async function detailAction(path, body) {
  if (!detailAlertId) { return; }
  const payload = await fetchJson('/api/alerts/' + detailAlertId + '/' + path, {
    method: 'POST',
    body: JSON.stringify(body || {}),
  });
  if (payload === null) {
    failToast('操作失败：' + (fetchJson.lastError || '请稍后重试'));
    return;
  }
  showToast('操作已保存', 'success');
  closeAlertDetail();
  if (typeof window.refreshAlerts === 'function') { window.refreshAlerts(); }
}

function initAlertDetail() {
  const dialog = detailNode('alert-detail');
  if (!dialog) { return; }
  detailNode('alert-detail-close').addEventListener('click', closeAlertDetail);
  detailNode('alert-detail-assign').addEventListener('click', function () {
    detailAction('assign', { assignee: detailNode('alert-detail-assignee').value.trim() });
  });
  detailNode('alert-detail-ack').addEventListener('click', function () {
    detailAction('ack', {
      assignee: detailNode('alert-detail-assignee').value.trim(),
      note: detailNode('alert-detail-note').value.trim(),
    });
  });
  detailNode('alert-detail-resolve').addEventListener('click', function () {
    detailAction('resolve', { note: detailNode('alert-detail-note').value.trim() });
  });
  detailNode('alert-detail-save-note').addEventListener('click', function () {
    detailAction('note', { note: detailNode('alert-detail-note').value });
  });
  document.addEventListener('click', function (event) {
    const row = event.target && event.target.closest ? event.target.closest('tr[data-alert-row]') : null;
    if (!row) { return; }
    if (event.target.closest('button, a, input, select, label')) { return; }
    openAlertDetail(intAttr(row, 'data-alert-row'));
  });
}
