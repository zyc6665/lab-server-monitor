import { fetchJson } from '../lib/api.js';

const ROLES = ['viewer', 'operator', 'admin'];
const LINK_STATUS_LABELS = {
  unmatched: '未匹配',
  auto: '自动匹配',
  confirmed: '已确认',
  conflict: '冲突',
  ignored: '已忽略',
};
const LINK_SOURCE_LABELS = {
  login: '登录名',
  alias: '别名',
  email: '邮箱',
  student_id: '学号',
  manual: '手工',
  system: '系统账号',
};
const IDENTITY_LABELS = {
  student: '学生',
  teacher: '老师',
  external: '外部',
  other: '其他',
};

const state = {
  users: [],
  members: [],
  aliases: new Map(),
  links: [],
  hosts: [],
  bulk: { batchId: null, plans: [] },
};

function fail(message) {
  if (message) window.alert(message);
}

function errorOf(result, fallback) {
  return (result && result.message) || fetchJson.lastError || fallback;
}

function cell(text, className) {
  const td = document.createElement('td');
  td.textContent = text == null ? '' : String(text);
  if (className) td.className = className;
  return td;
}

function button(text, onClick, className = 'secondary-button') {
  const el = document.createElement('button');
  el.type = 'button';
  el.className = className;
  el.textContent = text;
  el.addEventListener('click', onClick);
  return el;
}

function formatTime(value) {
  return value ? String(value).replace('T', ' ').slice(0, 19) : '—';
}

function memberName(id) {
  const member = state.members.find((item) => Number(item.id) === Number(id));
  return member ? member.display_name : '';
}

function option(value, label, selected) {
  const el = document.createElement('option');
  el.value = value;
  el.textContent = label;
  el.selected = Boolean(selected);
  return el;
}

// --- tabs -----------------------------------------------------------------
const tabButtons = Array.from(document.querySelectorAll('#access-tabs .range-tab'));
const panels = Array.from(document.querySelectorAll('.access-panel'));
for (const tab of tabButtons) {
  tab.addEventListener('click', () => {
    const name = tab.dataset.tab;
    for (const item of tabButtons) {
      const active = item === tab;
      item.classList.toggle('active', active);
      item.setAttribute('aria-selected', active ? 'true' : 'false');
    }
    for (const panel of panels) panel.hidden = panel.dataset.panel !== name;
  });
}

// --- platform accounts ----------------------------------------------------
const accessRoot = document.getElementById('access-rows');
const accessSummary = document.getElementById('access-summary');
const accessEmpty = document.getElementById('access-empty');
const accessCreate = document.getElementById('access-create');

function bindViewerScope(roleId, scopeId) {
  const role = document.getElementById(roleId);
  const scope = document.getElementById(scopeId);
  if (!role || !scope) return;
  const all = scope.querySelector('option[value="all"]');
  const sync = () => {
    const viewer = role.value === 'viewer';
    if (all) all.disabled = viewer;
    if (viewer) scope.value = 'self';
  };
  role.addEventListener('change', sync);
  sync();
}
bindViewerScope('access-role', 'access-scope');
bindViewerScope('platform-bulk-role', 'platform-bulk-scope');
const memberSelect = document.getElementById('access-member');

async function patchUser(id, payload) {
  const result = await fetchJson(`/api/access/users/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
  if (!result) fail(errorOf(result, '保存失败'));
  await loadAll();
}

function renderUser(user) {
  const tr = document.createElement('tr');
  tr.append(cell(user.username, 'mono'));

  const memberCell = document.createElement('td');
  const member = document.createElement('select');
  member.append(option('', '（未关联）', !user.member_id));
  for (const item of state.members) {
    member.append(option(String(item.id), item.display_name, Number(user.member_id) === Number(item.id)));
  }
  member.addEventListener('change', () =>
    patchUser(user.id, { member_id: member.value ? Number(member.value) : null }),
  );
  memberCell.append(member);

  const roleCell = document.createElement('td');
  const role = document.createElement('select');
  for (const value of ROLES) role.append(option(value, value, user.role === value));
  roleCell.append(role);

  const scopeCell = document.createElement('td');
  const scope = document.createElement('select');
  scope.append(option('self', 'self', user.scope === 'self'));
  scope.append(option('all', 'all', user.scope === 'all'));
  scope.querySelector('option[value="all"]').disabled = user.role === 'viewer';
  role.addEventListener('change', () => {
    if (role.value === 'viewer') {
      scope.value = 'self';
      scope.querySelector('option[value="all"]').disabled = true;
      patchUser(user.id, { role: role.value, scope: 'self' });
      return;
    }
    scope.querySelector('option[value="all"]').disabled = false;
    patchUser(user.id, { role: role.value });
  });
  scope.addEventListener('change', () => patchUser(user.id, { scope: scope.value }));
  scopeCell.append(scope);

  const status = cell(user.disabled ? '已禁用' : '启用');

  const actions = document.createElement('td');
  actions.className = 'access-actions';
  actions.append(
    button(user.disabled ? '启用' : '禁用', () =>
      patchUser(user.id, { disabled: !user.disabled }),
    ),
    button('重置密码', () => {
      const password = window.prompt(`为 ${user.username} 设置新密码（至少 8 位）`);
      if (password) patchUser(user.id, { password });
    }),
    button('到期日', () => {
      const value = window.prompt('到期日（YYYY-MM-DD，留空表示不限期）', user.expires_at || '');
      if (value !== null) patchUser(user.id, { expires_at: value.trim() || null });
    }),
    button('删除', async () => {
      if (!window.confirm(`确定删除账号 ${user.username}？`)) return;
      const result = await fetchJson(`/api/access/users/${user.id}`, { method: 'DELETE' });
      if (!result) fail(errorOf(result, '删除失败'));
      await loadAll();
    }),
  );

  tr.append(memberCell, roleCell, scopeCell, status, cell(user.expires_at || '—', 'mono'), cell(formatTime(user.last_login_at), 'mono'), actions);
  return tr;
}

async function loadUsers() {
  const payload = await fetchJson('/api/access/users');
  if (!payload) {
    accessSummary.textContent = fetchJson.lastError || '加载失败';
    return;
  }
  state.users = payload.users || [];
  accessRoot.replaceChildren(...state.users.map(renderUser));
  accessEmpty.hidden = state.users.length > 0;
  accessSummary.textContent = `${state.users.length} 个账号`;
  memberSelect.replaceChildren(option('', '自动新建成员', true));
  for (const item of state.members) memberSelect.append(option(String(item.id), item.display_name));
}

accessCreate.addEventListener('submit', async (event) => {
  event.preventDefault();
  const payload = {
    display_name: document.getElementById('access-display-name').value.trim(),
    username: document.getElementById('access-username').value.trim(),
    server_usernames: document.getElementById('access-server-usernames').value.trim(),
    password: document.getElementById('access-password').value,
    role: document.getElementById('access-role').value,
    expires_at: document.getElementById('access-expires-at').value || null,
    scope:
      document.getElementById('access-role').value === 'viewer'
        ? 'self'
        : document.getElementById('access-scope').value,
  };
  const memberId = memberSelect.value;
  if (memberId) payload.member_id = Number(memberId);
  const result = await fetchJson('/api/access/users', { method: 'POST', body: JSON.stringify(payload) });
  if (!result) {
    fail(errorOf(result, '创建失败'));
    return;
  }
  accessCreate.reset();
  await loadAll();
});

// --- members --------------------------------------------------------------
const memberRoot = document.getElementById('member-rows');
const memberSummary = document.getElementById('member-summary');
const memberEmpty = document.getElementById('member-empty');
const memberCreate = document.getElementById('member-create');

function renderMember(member) {
  const tr = document.createElement('tr');
  tr.append(cell(member.display_name), cell(member.login_username || '—', 'mono'));
  tr.append(cell(member.research_group || '—'), cell(member.cohort || '—'));
  tr.append(cell(IDENTITY_LABELS[member.identity] || member.identity || '—'));
  tr.append(cell(String(member.account_count ?? 0)), cell(member.status === 'disabled' ? '已停用' : '启用'));

  const aliasCell = document.createElement('td');
  const list = document.createElement('div');
  list.className = 'access-alias-list';
  const aliases = state.aliases.get(Number(member.id)) || [];
  if (aliases.length === 0) list.append(cell('—'));
  for (const alias of aliases) {
    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.textContent = `${alias.kind}: ${alias.value}`;
    list.append(badge);
  }
  aliasCell.append(list);

  const actions = document.createElement('td');
  actions.className = 'access-actions';
  actions.append(
    button('添加别名', async () => {
      const kind = (
        window.prompt('别名类型：username / email / student_id / other', 'username') || ''
      ).trim();
      if (!kind) return;
      const value = (window.prompt('别名值') || '').trim();
      if (!value) return;
      const result = await fetchJson(`/api/access/members/${member.id}/aliases`, {
        method: 'POST',
        body: JSON.stringify({ kind, value }),
      });
      if (!result) fail(errorOf(result, '添加别名失败'));
      await loadAll();
    }),
    button(member.status === 'disabled' ? '启用成员' : '停用成员', async () => {
      const disabling = member.status !== 'disabled';
      const hint = disabling
        ? '停用成员会同时禁用其平台账号、撤销现有登录并隐藏所有服务器账号；不会删除数据。继续？'
        : '重新启用成员不会自动恢复平台账号和服务器账号，需要分别启用。继续？';
      if (!window.confirm(hint)) return;
      const result = await fetchJson(`/api/access/members/${member.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: disabling ? 'disabled' : 'active' }),
      });
      if (!result) fail(errorOf(result, '保存失败'));
      await loadAll();
    }),
    button('编辑分类', async () => {
      const researchGroup = window.prompt('课题组（留空表示未填写）', member.research_group || '');
      if (researchGroup === null) return;
      const cohort = window.prompt('年级（留空表示未填写）', member.cohort || '');
      if (cohort === null) return;
      const identity = (
        window.prompt('身份：student / teacher / external / other', member.identity || 'student') || ''
      ).trim();
      if (!['student', 'teacher', 'external', 'other'].includes(identity)) {
        window.alert('身份必须是 student、teacher、external 或 other。');
        return;
      }
      const result = await fetchJson(`/api/access/members/${member.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          research_group: researchGroup.trim(),
          cohort: cohort.trim(),
          identity,
        }),
      });
      if (!result) fail(errorOf(result, '保存失败'));
      await loadAll();
    }),
    button('删除', async () => {
      if (!window.confirm(`删除成员 ${member.display_name}？其服务器账号关联会解除。`)) return;
      const result = await fetchJson(`/api/access/members/${member.id}`, { method: 'DELETE' });
      if (!result) fail(errorOf(result, '删除失败'));
      await loadAll();
    }),
  );
  tr.append(aliasCell, actions);
  return tr;
}
async function loadMembers() {
  const payload = await fetchJson('/api/access/members');
  if (!payload) {
    memberSummary.textContent = fetchJson.lastError || '加载失败';
    return;
  }
  state.members = payload.members || [];
  state.aliases = new Map();
  await Promise.all(
    state.members.map(async (member) => {
      const aliases = await fetchJson(`/api/access/members/${member.id}/aliases`);
      state.aliases.set(Number(member.id), (aliases && aliases.aliases) || []);
    }),
  );
  memberRoot.replaceChildren(...state.members.map(renderMember));
  memberEmpty.hidden = state.members.length > 0;
  memberSummary.textContent = `${state.members.length} 位成员`;
  const active = state.members.filter((member) => member.status === 'active');
  const platformBulk = document.getElementById('platform-bulk-members');
  platformBulk.replaceChildren(...active.map((member) => option(String(member.id), member.display_name)));
  const bulkMembers = document.getElementById('bulk-members');
  bulkMembers.replaceChildren(...active.map((member) => option(String(member.id), member.display_name)));
  fillTokenMembers();
}

memberCreate.addEventListener('submit', async (event) => {
  event.preventDefault();
  const payload = {
    display_name: document.getElementById('member-name').value.trim(),
    email: document.getElementById('member-email').value.trim(),
    student_id: document.getElementById('member-student-id').value.trim(),
    research_group: document.getElementById('member-research-group').value.trim(),
    cohort: document.getElementById('member-cohort').value.trim(),
    identity: document.getElementById('member-identity').value,
  };
  const result = await fetchJson('/api/access/members', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  if (!result) {
    fail(errorOf(result, '创建成员失败'));
    return;
  }
  memberCreate.reset();
  await loadAll();
});

// --- server-account links -------------------------------------------------
const linkRoot = document.getElementById('link-rows');
const linkEmpty = document.getElementById('link-empty');
const linkFilter = document.getElementById('link-status-filter');
const linkReconcile = document.getElementById('link-reconcile');

function linkAction(link) {
  const actions = document.createElement('td');
  actions.className = 'access-actions';
  if (link.status !== 'ignored') {
    const select = document.createElement('select');
    select.append(option('', '选择成员', true));
    for (const member of state.members) select.append(option(String(member.id), member.display_name));
    actions.append(select);
    actions.append(
      button('关联', async () => {
        if (!select.value) return;
        const result = await fetchJson('/api/access/links', {
          method: 'POST',
          body: JSON.stringify({
            host_name: link.host_name,
            username: link.username,
            member_id: Number(select.value),
          }),
        });
        if (!result) fail(errorOf(result, '关联失败'));
        await loadLinks();
      }),
    );
  }
  actions.append(
    button(link.status === 'ignored' ? '恢复' : '忽略', async () => {
      const path = link.status === 'ignored' ? '/api/access/links/unlink' : '/api/access/links/ignore';
      const result = await fetchJson(path, {
        method: 'POST',
        body: JSON.stringify({ host_name: link.host_name, username: link.username }),
      });
      if (!result) fail(errorOf(result, '操作失败'));
      await loadLinks();
    }),
    button('解除', async () => {
      const result = await fetchJson('/api/access/links/unlink', {
        method: 'POST',
        body: JSON.stringify({ host_name: link.host_name, username: link.username }),
      });
      if (!result) fail(errorOf(result, '解除失败'));
      await loadLinks();
    }),
  );
  return actions;
}

function renderLink(link) {
  const tr = document.createElement('tr');
  tr.append(cell(link.host_name, 'mono'), cell(link.username, 'mono'));
  tr.append(cell(link.display_name || memberName(link.member_id) || '—'));
  tr.append(cell(LINK_STATUS_LABELS[link.status] || link.status));
  tr.append(cell(LINK_SOURCE_LABELS[link.source] || link.source || '—'));
  tr.append(cell(formatTime(link.last_seen_at), 'mono'), linkAction(link));
  return tr;
}

async function loadLinks() {
  const status = linkFilter.value || 'all';
  const payload = await fetchJson(`/api/access/links?status=${encodeURIComponent(status)}`);
  if (!payload) {
    linkEmpty.hidden = false;
    linkEmpty.textContent = fetchJson.lastError || '加载失败';
    return;
  }
  state.links = payload.links || [];
  linkRoot.replaceChildren(...state.links.map(renderLink));
  linkEmpty.hidden = state.links.length > 0;
  linkEmpty.textContent = '还没有服务器账号记录。';
}

linkFilter.addEventListener('change', () => loadLinks());
linkReconcile.addEventListener('click', async () => {
  linkReconcile.disabled = true;
  try {
    const result = await fetchJson('/api/access/links/reconcile', { method: 'POST' });
    if (!result) fail(errorOf(result, '重新匹配失败'));
    await loadLinks();
  } finally {
    linkReconcile.disabled = false;
  }
});

// --- bulk provisioning ----------------------------------------------------
const platformBulkForm = document.getElementById('platform-bulk-form');
const platformBulkResult = document.getElementById('platform-bulk-result');
const bulkForm = document.getElementById('bulk-form');
const bulkHosts = document.getElementById('bulk-hosts');
const bulkPlanRows = document.getElementById('bulk-plan-rows');
const bulkSummary = document.getElementById('bulk-summary');
const bulkExecute = document.getElementById('bulk-execute');
const bulkReset = document.getElementById('bulk-reset');
const bulkStatus = document.getElementById('bulk-status');

function selectedValues(select) {
  return Array.from(select.selectedOptions || []).map((item) => item.value);
}

async function loadOptions() {
  const payload = await fetchJson('/api/access/options');
  if (!payload) return;
  state.hosts = payload.hosts || [];
  bulkHosts.replaceChildren(
    ...state.hosts.map((host) => option(host.name, `${host.name}${host.group ? ` · ${host.group}` : ''}`)),
  );
  if (state.members.length === 0) state.members = payload.members || [];
}

platformBulkForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const memberIds = selectedValues(document.getElementById('platform-bulk-members')).map(Number);
  if (memberIds.length === 0) {
    window.alert('请选择要开通的成员。');
    return;
  }
  const result = await fetchJson('/api/access/users/bulk', {
    method: 'POST',
    body: JSON.stringify({
      member_ids: memberIds,
      role: document.getElementById('platform-bulk-role').value,
      scope:
        document.getElementById('platform-bulk-role').value === 'viewer'
          ? 'self'
          : document.getElementById('platform-bulk-scope').value,
      password: document.getElementById('platform-bulk-password').value,
    }),
  });
  if (!result) {
    fail(errorOf(result, '批量创建失败'));
    return;
  }
  platformBulkResult.hidden = false;
  platformBulkResult.textContent = `已创建 ${(result.created || []).length} 个账号，跳过 ${(result.skipped || []).length} 个。`;
  platformBulkForm.reset();
  await loadAll();
});

function renderBulkPlans(payload) {
  const plans = payload.plans || [];
  state.bulk = { batchId: payload.batch_id, plans };
  bulkPlanRows.replaceChildren(
    ...plans.map((plan) => {
      const tr = document.createElement('tr');
      tr.append(cell(plan.host, 'mono'), cell(plan.account, 'mono'), cell(plan.display_name || '—'));
      tr.append(cell(plan.blocked ? '不可执行' : '待执行'));
      return tr;
    }),
  );
  const blocked = Number(payload.blocked || 0);
  bulkSummary.hidden = false;
  bulkSummary.textContent = `共 ${plans.length} 个目标，${blocked} 个不可执行，跳过 ${(payload.skipped || []).length} 个。`;
  bulkExecute.hidden = plans.length === 0;
  bulkReset.hidden = plans.length === 0;
  bulkStatus.hidden = true;
}

async function refreshBulkStatus() {
  if (!state.bulk.batchId) return;
  const payload = await fetchJson(`/api/users/bulk/status?batch_id=${encodeURIComponent(state.bulk.batchId)}`);
  if (!payload) return;
  bulkStatus.hidden = false;
  bulkStatus.textContent = `执行中：成功 ${payload.succeeded || 0}，失败 ${payload.failed || 0}，待执行 ${payload.pending || 0}，不可执行 ${payload.blocked || 0}。`;
  const jobs = new Map((payload.items || []).map((item) => [`${item.host}\0${item.account}`, item]));
  for (const tr of bulkPlanRows.querySelectorAll('tr')) {
    const host = tr.children[0]?.textContent || '';
    const account = tr.children[1]?.textContent || '';
    const item = jobs.get(`${host}\0${account}`);
    if (!item) continue;
    const job = item.job;
    tr.children[3].textContent = job
      ? job.state === 'running'
        ? '执行中'
        : job.ok
          ? '成功'
          : `失败：${job.error || ''}`
      : item.blocked
        ? '不可执行'
        : '待执行';
  }
  if (payload.finished_at) {
    bulkExecute.hidden = true;
    bulkStatus.textContent += ' 已完成。';
  } else {
    window.setTimeout(refreshBulkStatus, 1000);
  }
}

bulkForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const operation = document.getElementById('bulk-operation').value;
  const password = document.getElementById('bulk-password').value;
  if ((operation === 'create' || operation === 'password') && password.length < 8) {
    window.alert('创建或重置密码时，请填写至少 8 位密码。');
    return;
  }
  const hosts = selectedValues(bulkHosts);
  const group = document.getElementById('bulk-host-group').value.trim();
  const tag = document.getElementById('bulk-host-tag').value.trim();
  const memberIds = selectedValues(document.getElementById('bulk-members')).map(Number);
  const identity = document.getElementById('bulk-identity').value;
  const cohort = document.getElementById('bulk-cohort').value.trim();
  const researchGroup = document.getElementById('bulk-research-group').value.trim();
  if (hosts.length === 0 && !group && !tag) {
    window.alert('请选择主机、主机组或标签。');
    return;
  }
  if (memberIds.length === 0 && !identity && !cohort && !researchGroup) {
    window.alert('请选择成员，或填写身份/年级/课题组筛选。');
    return;
  }
  const result = await fetchJson('/api/users/bulk/plan', {
    method: 'POST',
    body: JSON.stringify({
      operation,
      host_names: hosts,
      host_groups: group ? [group] : [],
      host_tags: tag ? [tag] : [],
      member_ids: memberIds,
      identity,
      cohort,
      research_group: researchGroup,
      password,
      with_docker: document.getElementById('bulk-with-docker').checked,
      with_data: document.getElementById('bulk-with-data').checked,
    }),
  });
  if (!result) {
    fail(errorOf(result, '生成批量计划失败'));
    return;
  }
  renderBulkPlans(result);
});

bulkExecute.addEventListener('click', async () => {
  if (!state.bulk.batchId) return;
  if (!window.confirm(`确定执行这 ${state.bulk.plans.length} 个账号操作？`)) return;
  const result = await fetchJson('/api/users/bulk/execute', {
    method: 'POST',
    body: JSON.stringify({ batch_id: state.bulk.batchId }),
  });
  if (!result) {
    fail(errorOf(result, '启动批量执行失败'));
    return;
  }
  bulkExecute.hidden = true;
  bulkStatus.hidden = false;
  bulkStatus.textContent = '已开始执行…';
  window.setTimeout(refreshBulkStatus, 500);
});

bulkReset.addEventListener('click', () => {
  state.bulk = { batchId: null, plans: [] };
  bulkPlanRows.replaceChildren();
  bulkSummary.hidden = true;
  bulkExecute.hidden = true;
  bulkReset.hidden = true;
  bulkStatus.hidden = true;
});

// --- lifecycle ------------------------------------------------------------
const lifecycleFilter = document.getElementById('lifecycle-filter');
const lifecycleSummary = document.getElementById('lifecycle-summary');
const lifecycleRows = document.getElementById('lifecycle-rows');
const lifecycleEmpty = document.getElementById('lifecycle-empty');
const lifecycleRefresh = document.getElementById('lifecycle-refresh');
const lifecycleExpire = document.getElementById('lifecycle-expire');
const LIFECYCLE_LABELS = {
  expired: '已过期',
  expiring: '即将到期',
  disabled: '已停用',
  dormant: '长期休眠',
  stale: '长期未登录',
  orphaned: '孤立账号',
};
const SUMMARY_CARDS = [
  ['platform_expired', '平台账号过期'],
  ['platform_expiring', '平台账号即将到期'],
  ['account_expired', '服务器账号过期'],
  ['account_expiring', '服务器账号即将到期'],
  ['account_disabled', '手工停用'],
  ['orphaned', '孤立账号'],
  ['stale', '长期未登录'],
  ['dormant', '长期休眠'],
];

function renderLifecycleSummary(summary) {
  lifecycleSummary.replaceChildren(
    ...SUMMARY_CARDS.map(([key, label]) => {
      const card = document.createElement('div');
      card.className = 'stat-card';
      const value = document.createElement('div');
      value.className = 'stat-value';
      value.textContent = String(summary?.[key] ?? 0);
      const name = document.createElement('div');
      name.className = 'stat-label';
      name.textContent = label;
      card.append(value, name);
      return card;
    }),
  );
}

function lifecycleActions(account) {
  const actions = document.createElement('td');
  actions.className = 'access-actions';
  if (account.disabled_at) {
    actions.append(button('启用', async () => {
      const result = await fetchJson('/api/access/links/enable', {
        method: 'POST',
        body: JSON.stringify({ host_name: account.host_name, username: account.username }),
      });
      if (!result) fail(errorOf(result, '启用失败'));
      await loadLifecycle();
    }));
  } else {
    actions.append(button('停用', async () => {
      const reason = window.prompt('停用原因', 'manual');
      if (reason === null) return;
      const result = await fetchJson('/api/access/links/disable', {
        method: 'POST',
        body: JSON.stringify({
          host_name: account.host_name,
          username: account.username,
          reason: reason.trim() || 'manual',
        }),
      });
      if (!result) fail(errorOf(result, '停用失败'));
      await loadLifecycle();
    }));
  }
  return actions;
}

function renderLifecycleAccount(account) {
  const tr = document.createElement('tr');
  tr.append(cell(account.host_name, 'mono'), cell(account.username, 'mono'));
  tr.append(cell(account.display_name || memberName(account.member_id) || '—'));
  const tags = [];
  if (account.disabled_reason === 'expired') tags.push('已过期');
  if (account.disabled_at && account.disabled_reason !== 'expired') tags.push('已停用');
  if (account.status === 'unmatched' || account.status === 'conflict' || account.member_id === null) {
    tags.push('孤立');
  }
  tr.append(cell(tags.join(' · ') || '正常'));
  tr.append(cell(account.expires_at || '—', 'mono'));
  tr.append(cell(formatTime(account.last_seen_at), 'mono'));
  tr.append(cell(account.disabled_reason || '—'));
  tr.append(lifecycleActions(account));
  return tr;
}

async function loadLifecycle() {
  const status = lifecycleFilter.value || 'all';
  const payload = await fetchJson(`/api/access/lifecycle?status=${encodeURIComponent(status)}`);
  if (!payload) {
    lifecycleEmpty.hidden = false;
    lifecycleEmpty.textContent = fetchJson.lastError || '加载失败';
    return;
  }
  renderLifecycleSummary(payload.summary || {});
  const accounts = payload.accounts || [];
  lifecycleRows.replaceChildren(...accounts.map(renderLifecycleAccount));
  lifecycleEmpty.hidden = accounts.length > 0;
  lifecycleEmpty.textContent = '没有符合条件的账号。';
}

lifecycleFilter.addEventListener('change', () => loadLifecycle());
lifecycleRefresh.addEventListener('click', () => loadLifecycle());
lifecycleExpire.addEventListener('click', async () => {
  if (!window.confirm('停用已到期的平台账号，并忽略已到期的服务器账号？')) return;
  lifecycleExpire.disabled = true;
  try {
    const result = await fetchJson('/api/access/lifecycle/expire', { method: 'POST' });
    if (!result) {
      fail(errorOf(result, '到期处理失败'));
      return;
    }
    window.alert(`已停用 ${result.platform || 0} 个平台账号，处理 ${result.accounts || 0} 个服务器账号。`);
    await loadLifecycle();
    await loadUsers();
  } finally {
    lifecycleExpire.disabled = false;
  }
});

// --- read-only API tokens ------------------------------------------------
const tokenRows = document.getElementById('token-rows');
const tokenEmpty = document.getElementById('token-empty');
const tokenCreated = document.getElementById('token-created');
const tokenCreate = document.getElementById('token-create');
const tokenMember = document.getElementById('token-member');
const tokenScope = document.getElementById('token-scope');

function syncTokenMember() {
  if (!tokenMember || !tokenScope) return;
  tokenMember.disabled = tokenScope.value !== 'self';
  if (tokenScope.value === 'self' && !tokenMember.value && tokenMember.options.length > 0) {
    tokenMember.value = tokenMember.options[0].value;
  }
}
tokenScope?.addEventListener('change', syncTokenMember);

function renderTokenRows(tokens) {
  if (!tokenRows) return;
  tokenRows.replaceChildren();
  tokenEmpty.hidden = tokens.length > 0;
  for (const token of tokens) {
    const tr = document.createElement('tr');
    tr.append(cell(token.name));
    tr.append(cell(token.role));
    tr.append(cell(token.scope));
    tr.append(cell(token.member_name || '—'));
    tr.append(cell(formatTime(token.expires_at)));
    tr.append(cell(formatTime(token.last_used_at)));
    const ops = document.createElement('td');
    ops.append(button('撤销', async () => {
      if (!window.confirm(`撤销 API 令牌「${token.name}」？`)) return;
      const result = await fetchJson(`/api/access/tokens/${token.id}`, { method: 'DELETE' });
      if (!result) {
        fail(errorOf(result, '撤销失败'));
        return;
      }
      await loadTokens();
    }, 'danger-button'));
    tr.append(ops);
    tokenRows.append(tr);
  }
}

async function loadTokens() {
  if (!tokenRows) return;
  const result = await fetchJson('/api/access/tokens');
  if (!result) {
    fail(errorOf(result, '读取 API 令牌失败'));
    return;
  }
  renderTokenRows(result.tokens || []);
}

function fillTokenMembers() {
  if (!tokenMember) return;
  tokenMember.replaceChildren(option('', '请选择成员'));
  for (const member of state.members) {
    tokenMember.append(option(String(member.id), member.display_name));
  }
  syncTokenMember();
}

tokenCreate?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const name = document.getElementById('token-name').value.trim();
  if (!name) return;
  const payload = {
    name,
    role: document.getElementById('token-role').value,
    scope: tokenScope.value,
    expires_at: document.getElementById('token-expires').value || null,
  };
  if (tokenScope.value === 'self') {
    const memberId = Number(tokenMember.value);
    if (!memberId) {
      fail('self 范围的令牌必须选择成员');
      return;
    }
    payload.member_id = memberId;
  }
  const result = await fetchJson('/api/access/tokens', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  if (!result) {
    fail(errorOf(result, '创建令牌失败'));
    return;
  }
  tokenCreated.hidden = false;
  tokenCreated.textContent = `新令牌（只显示一次）：${result.token}`;
  document.getElementById('token-name').value = '';
  await loadTokens();
});

async function loadAll() {
  await loadMembers();
  await loadUsers();
  await loadLinks();
  await loadOptions();
  await loadLifecycle();
  await loadTokens();
}

loadAll();
