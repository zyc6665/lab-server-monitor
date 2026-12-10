/**
 * 审计日志页：筛选 + 分页浏览 `/api/system/audit`。
 * 只读；所有单元格用 textContent 渲染。
 */
import { fetchJson } from '../lib/api.js';

const PAGE_SIZE = 50;

const rowsEl = document.getElementById('audit-rows');
const summaryEl = document.getElementById('audit-summary');
const pageInfoEl = document.getElementById('audit-page-info');
const totalEl = document.getElementById('audit-total');
const prevBtn = document.getElementById('audit-prev');
const nextBtn = document.getElementById('audit-next');
const form = document.getElementById('audit-filters');

const state = { offset: 0, total: 0, loaded: 0 };

function valueOf(id) {
  const el = document.getElementById(id);
  return el ? String(el.value || '').trim() : '';
}

function toIso(value) {
  if (!value) { return ''; }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

function buildQuery() {
  const params = new URLSearchParams();
  const actor = valueOf('audit-actor');
  const action = valueOf('audit-action');
  const from = toIso(valueOf('audit-from'));
  const to = toIso(valueOf('audit-to'));
  if (actor) { params.set('actor', actor); }
  if (action) { params.set('action', action); }
  if (from) { params.set('from', from); }
  if (to) { params.set('to', to); }
  params.set('limit', String(PAGE_SIZE));
  params.set('offset', String(state.offset));
  return params.toString();
}

function cell(text, className) {
  const td = document.createElement('td');
  td.textContent = text == null || text === '' ? '—' : String(text);
  if (className) { td.className = className; }
  return td;
}

function showEmpty(message) {
  rowsEl.replaceChildren();
  const tr = document.createElement('tr');
  const td = document.createElement('td');
  td.colSpan = 6;
  td.className = 'empty';
  td.textContent = message;
  tr.appendChild(td);
  rowsEl.appendChild(tr);
}

function render(payload) {
  const entries = Array.isArray(payload.entries) ? payload.entries : [];
  state.total = Number(payload.total) || 0;
  state.loaded = entries.length;
  rowsEl.replaceChildren();

  if (entries.length === 0) {
    showEmpty('没有符合条件的审计记录，试试放宽筛选条件或清空时间范围。');
  } else {
    for (const entry of entries) {
      const tr = document.createElement('tr');
      tr.appendChild(cell(entry.at, 'mono'));
      tr.appendChild(cell(entry.actor));
      tr.appendChild(cell(entry.action, 'mono'));
      tr.appendChild(cell(entry.target, 'mono'));
      tr.appendChild(cell(entry.ip, 'mono'));
      const result = cell(entry.result);
      if (entry.result === 'ok') { result.className = 'audit-ok'; }
      else if (String(entry.result || '').startsWith('error')) { result.className = 'audit-error'; }
      tr.appendChild(result);
      rowsEl.appendChild(tr);
    }
  }

  const first = state.total === 0 ? 0 : state.offset + 1;
  const last = state.offset + entries.length;
  summaryEl.textContent = `共 ${state.total} 条`;
  pageInfoEl.textContent = first ? `显示 ${first}–${last}` : '';
  totalEl.textContent = `第 ${Math.floor(state.offset / PAGE_SIZE) + 1} 页`;
  prevBtn.disabled = state.offset <= 0;
  nextBtn.disabled = state.offset + entries.length >= state.total;
}

async function load() {
  summaryEl.textContent = '正在加载…';
  try {
    const payload = await fetchJson('/api/system/audit?' + buildQuery());
    if (!payload) { throw new Error('empty'); }
    render(payload);
  } catch {
    summaryEl.textContent = '加载失败';
    showEmpty('审计日志加载失败，请检查后台服务是否在运行。');
    prevBtn.disabled = true;
    nextBtn.disabled = true;
  }
}

form?.addEventListener('submit', (event) => {
  event.preventDefault();
  state.offset = 0;
  load();
});

document.getElementById('audit-reset')?.addEventListener('click', () => {
  for (const id of ['audit-actor', 'audit-action', 'audit-from', 'audit-to']) {
    const el = document.getElementById(id);
    if (el) { el.value = ''; }
  }
  state.offset = 0;
  load();
});

prevBtn?.addEventListener('click', () => {
  state.offset = Math.max(0, state.offset - PAGE_SIZE);
  load();
});

nextBtn?.addEventListener('click', () => {
  if (state.offset + state.loaded >= state.total) { return; }
  state.offset += PAGE_SIZE;
  load();
});

load();
