import { fetchJson } from '../lib/api.js';

const root = document.getElementById('inventory-hosts');
const summary = document.getElementById('inventory-summary');
const empty = document.getElementById('inventory-empty');

function renderHost(host) {
  const card = document.createElement('section');
  card.className = 'sub-card inventory-host';

  const head = document.createElement('div');
  head.className = 'section-head';
  const title = document.createElement('h3');
  title.textContent = host.host_name;
  const at = document.createElement('span');
  at.className = 'muted small';
  at.textContent = host.collected_at ? `采集于 ${String(host.collected_at).replace('T', ' ').slice(0, 19)}` : '无快照';
  head.append(title, at);
  card.append(head);

  if (host.changes && host.changes.length) {
    const drift = document.createElement('p');
    drift.className = 'inventory-drift';
    drift.textContent = `变化 ${host.changes.length} 项：` + host.changes
      .map((change) => `${change.name} ${change.change === 'added' ? '新增' : change.change === 'removed' ? '移除' : `${change.from || '—'} → ${change.to || '—'}`}`)
      .join('；');
    card.append(drift);
  }

  const wrap = document.createElement('div');
  wrap.className = 'table-wrap';
  const table = document.createElement('table');
  table.className = 'data-table';
  const thead = document.createElement('thead');
  thead.innerHTML = '<tr><th>类型</th><th>名称</th><th>版本 / 驱动</th><th>备注</th></tr>';
  const tbody = document.createElement('tbody');
  for (const item of host.items) {
    const tr = document.createElement('tr');
    for (const value of [item.kind, item.name, item.version || '—', item.detail || '—']) {
      const td = document.createElement('td');
      td.textContent = String(value);
      tr.append(td);
    }
    tbody.append(tr);
  }
  table.append(thead, tbody);
  wrap.append(table);
  card.append(wrap);
  return card;
}

async function load() {
  const payload = await fetchJson('/api/inventory');
  if (!payload) {
    summary.textContent = fetchJson.lastError || '加载失败';
    return;
  }
  const hosts = payload.hosts || [];
  root.replaceChildren(...hosts.map(renderHost));
  empty.hidden = hosts.length > 0;
  const items = hosts.reduce((sum, host) => sum + host.items.length, 0);
  summary.textContent = `${hosts.length} 台主机 / ${items} 项资产`;
}

load();
