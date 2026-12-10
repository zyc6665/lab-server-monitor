import { fetchJson } from '../lib/api.js';

const hostSelect = document.getElementById('slurm-host');
const status = document.getElementById('slurm-status');
const nodesBody = document.getElementById('slurm-nodes');
const jobsBody = document.getElementById('slurm-jobs');
const nodesEmpty = document.getElementById('slurm-nodes-empty');
const jobsEmpty = document.getElementById('slurm-jobs-empty');
const nodeCount = document.getElementById('slurm-node-count');
const jobCount = document.getElementById('slurm-job-count');
let loadedHosts = false;

function fillTable(body, rows, cells) {
  body.replaceChildren(...rows.map((row) => {
    const tr = document.createElement('tr');
    for (const value of cells(row)) {
      const td = document.createElement('td');
      td.textContent = value === null || value === undefined || value === '' ? '—' : String(value);
      tr.append(td);
    }
    return tr;
  }));
}

async function load() {
  status.textContent = '正在通过 SSH 查询 Slurm…';
  const host = hostSelect.value ? `?host=${encodeURIComponent(hostSelect.value)}` : '';
  const payload = await fetchJson(`/api/slurm${host}`);
  if (!payload) {
    status.textContent = fetchJson.lastError || '查询失败';
    return;
  }
  if (!loadedHosts && payload.hosts) {
    hostSelect.replaceChildren(...payload.hosts.map((name) => {
      const option = document.createElement('option');
      option.value = name;
      option.textContent = name;
      if (name === payload.host_name) option.selected = true;
      return option;
    }));
    loadedHosts = true;
  }
  if (!payload.available) {
    status.textContent = `无法读取 Slurm：${payload.message || '主机未安装 Slurm'}`;
    fillTable(nodesBody, [], (row) => row);
    fillTable(jobsBody, [], (row) => row);
    nodesEmpty.hidden = false;
    jobsEmpty.hidden = false;
    nodeCount.textContent = '';
    jobCount.textContent = '';
    return;
  }
  status.textContent = `主机 ${payload.host_name} · ${payload.cached ? '缓存结果' : '刚刚采集'}`;
  fillTable(nodesBody, payload.nodes || [], (row) => [row.partition, row.availability, row.nodes, row.state, row.node_list]);
  fillTable(jobsBody, payload.jobs || [], (row) => [row.id, row.user, row.partition, row.name, row.state, row.time, row.node_list]);
  nodesEmpty.hidden = (payload.nodes || []).length > 0;
  jobsEmpty.hidden = (payload.jobs || []).length > 0;
  nodeCount.textContent = `${(payload.nodes || []).length} 个分区`;
  jobCount.textContent = `${(payload.jobs || []).length} 个作业`;
}

hostSelect.addEventListener('change', load);
document.getElementById('slurm-refresh').addEventListener('click', load);
load();
