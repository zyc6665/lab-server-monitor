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

const state = {
  users: [],
  members: [],
  aliases: new Map(),
  links: [],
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
  role.addEventListener('change', () => patchUser(user.id, { role: role.value }));
  roleCell.append(role);

  const scopeCell = document.createElement('td');
  const scope = document.createElement('select');
  scope.append(option('self', 'self', user.scope === 'self'));
  scope.append(option('all', 'all', user.scope === 'all'));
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
    button('删除', async () => {
      if (!window.confirm(`确定删除账号 ${user.username}？`)) return;
      const result = await fetchJson(`/api/access/users/${user.id}`, { method: 'DELETE' });
      if (!result) fail(errorOf(result, '删除失败'));
      await loadAll();
    }),
  );

  tr.append(memberCell, roleCell, scopeCell, status, cell(formatTime(user.last_login_at), 'mono'), actions);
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
    password: document.getElementById('access-password').value,
    role: document.getElementById('access-role').value,
    scope: document.getElementById('access-scope').value,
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
    button(member.status === 'disabled' ? '启用' : '停用', async () => {
      const result = await fetchJson(`/api/access/members/${member.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: member.status === 'disabled' ? 'active' : 'disabled' }),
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
}

memberCreate.addEventListener('submit', async (event) => {
  event.preventDefault();
  const payload = {
    display_name: document.getElementById('member-name').value.trim(),
    email: document.getElementById('member-email').value.trim(),
    student_id: document.getElementById('member-student-id').value.trim(),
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

async function loadAll() {
  await loadMembers();
  await loadUsers();
  await loadLinks();
}

loadAll();
