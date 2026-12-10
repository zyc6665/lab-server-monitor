/* SFTP file browser riding on the terminal page (admin or local desktop, opt-in setting). */
(function () {
  'use strict';

  var panel = document.getElementById('sftp-panel');
  if (!panel) return;
  var meta = document.querySelector('meta[name="csrf-token"]');
  var csrfToken = meta ? meta.getAttribute('content') : '';
  var hostSelect = document.getElementById('sftp-host');
  var pathLabel = document.getElementById('sftp-path');
  var tbody = document.getElementById('sftp-entries');
  var status = document.getElementById('sftp-status');
  var empty = document.getElementById('sftp-empty');
  var current = '.';
  var root = '/';

  function setStatus(text) { status.textContent = text || ''; }

  function request(url, options) {
    var opts = options || {};
    opts.credentials = 'same-origin';
    opts.headers = Object.assign({ 'X-CSRF-Token': csrfToken }, opts.headers || {});
    return fetch(url, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) {
        if (!res.ok) throw new Error(body.message || body.error || ('HTTP ' + res.status));
        return body;
      });
    });
  }

  function humanSize(bytes) {
    var value = Number(bytes) || 0;
    var units = ['B', 'KB', 'MB', 'GB'];
    var index = 0;
    while (value >= 1024 && index < units.length - 1) { value /= 1024; index += 1; }
    return value.toFixed(index === 0 ? 0 : 1) + ' ' + units[index];
  }

  function joinPath(base, name) {
    if (!name) return base;
    return base.replace(/\/$/, '') + '/' + name;
  }

  function parentOf(path) {
    var trimmed = path.replace(/\/+$/, '');
    var index = trimmed.lastIndexOf('/');
    if (index <= 0) return '.';
    return trimmed.slice(0, index);
  }

  function render(entries) {
    tbody.replaceChildren();
    empty.hidden = entries.length > 0;
    entries.forEach(function (entry) {
      var tr = document.createElement('tr');
      var nameCell = document.createElement('td');
      if (entry.directory) {
        var button = document.createElement('button');
        button.type = 'button';
        button.className = 'link-button';
        button.textContent = entry.name + '/';
        button.addEventListener('click', function () { load(joinPath(current, entry.name)); });
        nameCell.append(button);
      } else {
        var link = document.createElement('a');
        link.href = '/api/sftp/download?host=' + encodeURIComponent(hostSelect.value) +
          '&path=' + encodeURIComponent(joinPath(current, entry.name));
        link.textContent = entry.name;
        nameCell.append(link);
      }
      var sizeCell = document.createElement('td');
      sizeCell.textContent = entry.directory ? '—' : humanSize(entry.size);
      var timeCell = document.createElement('td');
      timeCell.textContent = entry.mtime ? String(entry.mtime).replace('T', ' ').slice(0, 19) : '—';
      tr.append(nameCell, sizeCell, timeCell);
      tbody.append(tr);
    });
  }

  function load(path) {
    if (!hostSelect.value) return;
    setStatus('加载中…');
    request('/api/sftp/list?host=' + encodeURIComponent(hostSelect.value) + '&path=' + encodeURIComponent(path || '.'))
      .then(function (payload) {
        current = payload.path;
        root = payload.root;
        pathLabel.textContent = current;
        setStatus('');
        render(payload.entries || []);
      })
      .catch(function (error) {
        setStatus(error.message);
        if (/未启用|forbidden/.test(error.message)) panel.hidden = true;
      });
  }

  function init() {
    var hosts = window.__TERMINAL_HOSTS__ || [];
    if (!hosts.length) return;
    hostSelect.replaceChildren();
    hosts.forEach(function (host) {
      var option = document.createElement('option');
      option.value = host.name;
      option.textContent = host.name + ' · ' + host.host;
      hostSelect.append(option);
    });
    panel.hidden =
      window.__TERMINAL_ALLOWED__ !== true && window.__TERMINAL_DESKTOP__ !== true;
    if (panel.hidden) return;
    hostSelect.addEventListener('change', function () { load('.'); });
    document.getElementById('sftp-up').addEventListener('click', function () { load(parentOf(current)); });
    document.getElementById('sftp-refresh').addEventListener('click', function () { load(current); });
    document.getElementById('sftp-mkdir').addEventListener('click', function () {
      var name = window.prompt('新目录名称');
      if (!name) return;
      request('/api/sftp/mkdir', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ host: hostSelect.value, path: joinPath(current, name) }),
      }).then(function () { load(current); }).catch(function (error) { setStatus(error.message); });
    });
    document.getElementById('sftp-upload').addEventListener('change', function (event) {
      var file = event.target.files && event.target.files[0];
      if (!file) return;
      setStatus('上传中…');
      file.arrayBuffer().then(function (buffer) {
        return request('/api/sftp/upload?host=' + encodeURIComponent(hostSelect.value) +
          '&path=' + encodeURIComponent(joinPath(current, file.name)), {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: buffer,
        });
      }).then(function () {
        setStatus('已上传');
        load(current);
        event.target.value = '';
      }).catch(function (error) { setStatus(error.message); });
    });
    load('.');
  }

  init();
})();
