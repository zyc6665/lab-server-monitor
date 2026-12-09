import { fetchJson } from '../lib/api.js';

const root = document.getElementById('access-rows');
const summary = document.getElementById('access-summary');
const empty = document.getElementById('access-empty');
const createForm = document.getElementById('access-create');
const ROLES = ['viewer', 'operator', 'admin'];

function fail(message) {
  if (message) window.alert(message);
}

async function patchUser(id, payload) {
  const result = await fetchJson(`/api/access/users/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
  if (!result) fail(fetchJson.lastError || '保存失败');
  await load();
}

function renderRow(user) {
  const tr = document.createElement('tr');
  const name = document.createElement('td');
  name.textContent = user.username;

  const roleCell = document.createElement('td');
  const role = document.createElement('select');
  for (const value of ROLES) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = value;
    if (user.role === value) option.selected = true;
    role.append(option);
  }
  role.addEventListener('change', () => patchUser(user.id, { role: role.value }));
  roleCell.append(role);

  const state = document.createElement('td');
  state.textContent = user.disabled ? '已禁用' : '启用';

  const created = document.createElement('td');
  created.className = 'mono';
  created.textContent = String(user.created_at || '').replace('T', ' ').slice(0, 19);

  const actions = document.createElement('td');
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'secondary-button';
  toggle.textContent = user.disabled ? '启用' : '禁用';
  toggle.addEventListener('click', () => patchUser(user.id, { disabled: !user.disabled }));
  const reset = document.createElement('button');
  reset.type = 'button';
  reset.className = 'secondary-button';
  reset.textContent = '重置密码';
  reset.addEventListener('click', () => {
    const password = window.prompt(`为 ${user.username} 设置新密码（至少 8 位）`);
    if (password) patchUser(user.id, { password });
  });
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'secondary-button';
  remove.textContent = '删除';
  remove.addEventListener('click', async () => {
    if (!window.confirm(`确定删除账号 ${user.username}？`)) return;
    const result = await fetchJson(`/api/access/users/${user.id}`, { method: 'DELETE' });
    if (!result) fail(fetchJson.lastError || '删除失败');
    await load();
  });
  actions.append(toggle, reset, remove);

  tr.append(name, roleCell, state, created, actions);
  return tr;
}

export async function load() {
  const payload = await fetchJson('/api/access/users');
  if (!payload) {
    summary.textContent = fetchJson.lastError || '加载失败';
    return;
  }
  const users = payload.users || [];
  root.replaceChildren(...users.map(renderRow));
  empty.hidden = users.length > 0;
  summary.textContent = `${users.length} 个账号`;
}

createForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const username = document.getElementById('access-username').value.trim();
  const password = document.getElementById('access-password').value;
  const role = document.getElementById('access-role').value;
  const result = await fetchJson('/api/access/users', {
    method: 'POST',
    body: JSON.stringify({ username, password, role }),
  });
  if (!result) {
    fail(fetchJson.lastError || '创建失败');
    return;
  }
  createForm.reset();
  await load();
});

load();
