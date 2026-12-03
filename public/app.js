// Trang quản trị sql-server-mcp: JS thuần, không build. Dữ liệu từ server luôn gắn bằng
// textContent (không innerHTML) để tên kết nối/khoá/câu SQL không chạy được như HTML.
'use strict';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

let csrf = '';
let connections = [];
let keys = [];

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (name === 'class') node.className = value;
    else if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else node[name] = value;
  }
  for (const child of children.flat()) node.append(child instanceof Node ? child : String(child ?? ''));
  return node;
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(method !== 'GET' ? { 'X-CSRF-Token': csrf } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/api/login' && path !== '/api/password') {
    await boot();
    throw new Error('Phiên đăng nhập đã hết, đăng nhập lại.');
  }
  if (!res.ok) throw new Error(data.error || `Lỗi ${res.status}`);
  return data;
}

function toast(text) {
  const box = $('#toast');
  box.textContent = text;
  box.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (box.hidden = true), 2500);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('Đã chép.');
  } catch {
    // Trình duyệt chặn bộ nhớ tạm (không cấp quyền, trang mất focus): để người dùng tự chép.
    toast('Không chép được, hãy bôi đen rồi chép tay.');
  }
}

const formatTime = (iso) => (iso ? new Date(iso).toLocaleString('vi-VN') : '');

/** Chạy việc của một nút: khoá nút trong lúc chờ, lỗi thì hiện vào `errorBox`. */
async function busy(button, errorBox, work) {
  if (errorBox) errorBox.textContent = '';
  if (button) button.disabled = true;
  try {
    await work();
  } catch (error) {
    if (errorBox) errorBox.textContent = error.message;
    else toast(error.message);
  } finally {
    if (button) button.disabled = false;
  }
}

function show(view) {
  for (const name of ['setup', 'login', 'main']) $(`#view-${name}`).hidden = name !== view;
  $('#logout').hidden = view !== 'main';
}

async function boot() {
  const state = await fetch('/api/state', { credentials: 'same-origin' }).then((res) => res.json());
  csrf = state.csrf || '';
  if (!state.passwordSet) return show('setup');
  if (!state.loggedIn) return show('login');
  show('main');
  await refreshAll();
}

async function refreshAll() {
  [connections, keys] = await Promise.all([api('GET', '/api/connections'), api('GET', '/api/keys')]);
  renderConnections();
  renderKeys();
  renderLogFilters();
}

// ---------- Đăng nhập ----------

$('#setup-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const form = event.target;
  busy(form.querySelector('button'), $('[data-error]', form), async () => {
    if (form.password.value !== form.again.value) throw new Error('Hai lần nhập không khớp.');
    csrf = (await api('POST', '/api/setup', { password: form.password.value })).csrf;
    form.reset();
    show('main');
    await refreshAll();
  });
});

$('#login-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const form = event.target;
  busy(form.querySelector('button'), $('[data-error]', form), async () => {
    csrf = (await api('POST', '/api/login', { password: form.password.value })).csrf;
    form.reset();
    show('main');
    await refreshAll();
  });
});

$('#logout').addEventListener('click', () => busy(null, null, async () => {
  await api('POST', '/api/logout');
  csrf = '';
  show('login');
}));

for (const tab of $$('.tabs button')) {
  tab.addEventListener('click', () => {
    for (const other of $$('.tabs button')) other.classList.toggle('active', other === tab);
    for (const panel of $$('[data-panel]')) panel.hidden = panel.dataset.panel !== tab.dataset.tab;
    if (tab.dataset.tab === 'logs') loadLogs();
  });
}

// ---------- Kết nối ----------

const MODE_LABEL = { 'chi-doc': 'Chỉ đọc', 'doc-ghi': 'Đọc - ghi' };
const connForm = $('#conn-form');
let editingConn = null;

function renderConnections() {
  const rows = connections.map((conn) =>
    el('tr', {},
      el('td', {}, conn.name),
      el('td', {}, conn.server),
      el('td', {}, conn.database),
      el('td', {}, MODE_LABEL[conn.mode] + (conn.hasWriteString ? ' (chuỗi ghi riêng)' : '')),
      el('td', {}, el('div', { class: 'actions' },
        el('button', { class: 'secondary', onclick: (e) => testSaved(conn, e.target) }, 'Thử'),
        el('button', { class: 'secondary', onclick: () => openConnForm(conn) }, 'Sửa'),
        el('button', { class: 'danger', onclick: () => deleteConn(conn) }, 'Xoá'),
      )),
    ),
  );
  $('#conn-rows').replaceChildren(...(rows.length ? rows : [el('tr', {}, el('td', { class: 'empty', colSpan: 5 }, 'Chưa có kết nối nào.'))]));
}

/**
 * Mã kết nối tự sinh từ tên lúc thêm mới, người dùng không phải nhập. Mã cố định sau khi tạo
 * (khoá và nhật ký gắn theo mã), nên đổi tên về sau không đổi mã. Trùng thì thêm -2, -3...
 */
function connIdFromName(name) {
  const base = name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'ket-noi';
  const taken = new Set(connections.map((conn) => conn.id));
  let id = base;
  for (let n = 2; taken.has(id); n += 1) id = `${base}-${n}`;
  return id;
}

function openConnForm(conn) {
  editingConn = conn || null;
  connForm.reset();
  connForm.hidden = false;
  $('[data-title]', connForm).textContent = conn ? `Sửa kết nối ${conn.name}` : 'Thêm kết nối';
  connForm.name.value = conn ? conn.name : '';
  connForm.mode.value = conn ? conn.mode : 'chi-doc';
  connForm.encrypt.checked = conn ? conn.encrypt : true;
  connForm.trustServerCertificate.checked = conn ? conn.trustServerCertificate : true;
  connForm.readString.required = !conn;
  connForm.readString.placeholder = conn ? '(giữ nguyên chuỗi đã lưu)' : 'Server=...;Database=...;User Id=...;Password=...';
  connForm.writeString.placeholder = conn && conn.hasWriteString ? '(giữ nguyên chuỗi ghi đã lưu)' : '';
  for (const node of $$('[data-edit-only]', connForm)) node.hidden = !(conn && conn.hasWriteString);
  syncWriteVisibility();
  $('[data-result]', connForm).textContent = '';
  connForm.scrollIntoView({ behavior: 'smooth' });
}

function syncWriteVisibility() {
  const writable = connForm.mode.value === 'doc-ghi';
  $('[data-write]', connForm).hidden = !writable;
}

/** Thân gửi lên: ô chuỗi để trống thì không gửi, server giữ chuỗi cũ. */
function connBody() {
  const body = {
    name: connForm.name.value,
    mode: connForm.mode.value,
    encrypt: connForm.encrypt.checked,
    trustServerCertificate: connForm.trustServerCertificate.checked,
  };
  if (connForm.readString.value.trim()) body.readString = connForm.readString.value;
  if (connForm.clearWrite.checked) body.writeString = null;
  else if (connForm.mode.value === 'doc-ghi' && connForm.writeString.value.trim()) body.writeString = connForm.writeString.value;
  return body;
}

function showTestResult(box, result) {
  box.className = `result ${result.ok ? 'ok' : 'fail'}`;
  if (!result.ok) {
    box.textContent = `Không kết nối được: ${result.error}`;
    return;
  }
  const lines = [`Kết nối được. ${result.version || ''}`];
  if (result.readCanWrite) lines.push('Cảnh báo: login đọc có quyền ghi (INSERT). Nên đổi sang login chỉ có db_datareader.');
  if (result.writeOk === false) lines.push(`Đường ghi lỗi: ${result.writeError}`);
  if (result.writeOk && result.writeCanWrite === false) lines.push('Cảnh báo: login ghi không có quyền INSERT.');
  box.textContent = lines.join('\n');
}

connForm.mode.addEventListener('change', syncWriteVisibility);
$('[data-cancel]', connForm).addEventListener('click', () => (connForm.hidden = true));

$('[data-test]', connForm).addEventListener('click', (event) => {
  const box = $('[data-result]', connForm);
  busy(event.target, box, async () => {
    box.className = 'result';
    box.textContent = 'Đang thử...';
    const body = { ...connBody(), ...(editingConn ? { id: editingConn.id } : {}) };
    if (body.writeString === null) delete body.writeString;
    showTestResult(box, await api('POST', '/api/connections/test', body));
  });
});

connForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const box = $('[data-result]', connForm);
  busy(connForm.querySelector('button[type=submit]'), box, async () => {
    box.className = 'result fail';
    if (editingConn) {
      await api('PUT', `/api/connections/${encodeURIComponent(editingConn.id)}`, connBody());
    } else {
      // Đọc lại danh sách trước khi sinh mã (trang có thể cũ); server vẫn chặn trùng bằng ?create=1.
      connections = await api('GET', '/api/connections');
      const id = connIdFromName(connForm.name.value);
      await api('PUT', `/api/connections/${encodeURIComponent(id)}?create=1`, connBody());
    }
    connForm.hidden = true;
    toast('Đã lưu kết nối.');
    await refreshAll();
  });
});

async function testSaved(conn, button) {
  await busy(button, null, async () => {
    const result = await api('POST', `/api/connections/${encodeURIComponent(conn.id)}/test`);
    const box = el('p');
    showTestResult(box, result);
    toast(box.textContent.split('\n')[0]);
    if (box.textContent.includes('\n') || !result.ok) alert(box.textContent);
  });
}

async function deleteConn(conn) {
  if (!confirm(`Xoá kết nối "${conn.name}"? Các khoá đang dùng kết nối này sẽ mất quyền với nó. Không hoàn tác được.`)) return;
  await busy(null, null, async () => {
    await api('DELETE', `/api/connections/${encodeURIComponent(conn.id)}`);
    toast('Đã xoá kết nối.');
    await refreshAll();
  });
}

$('#conn-new').addEventListener('click', () => openConnForm(null));

// ---------- Khoá ----------

const keyForm = $('#key-form');
let editingKey = null;

function renderKeys() {
  const nameOf = (id) => connections.find((conn) => conn.id === id)?.name || id;
  const rows = keys.map((key) =>
    el('tr', {},
      el('td', {}, key.name),
      el('td', {}, key.connections.length ? key.connections.map(nameOf).join(', ') : '(chưa gắn kết nối nào)'),
      el('td', {}, key.canWrite ? 'Đọc - ghi' : 'Chỉ đọc'),
      el('td', {}, el('code', {}, key.last4 ? `…${key.last4}` : '…')),
      el('td', {}, key.lastUsedAt ? formatTime(key.lastUsedAt) : 'Chưa dùng'),
      el('td', {}, el('div', { class: 'actions' },
        el('button', { class: 'secondary', onclick: () => openKeyForm(key) }, 'Sửa'),
        el('button', { class: 'danger', onclick: () => deleteKey(key) }, 'Xoá'),
      )),
    ),
  );
  $('#key-rows').replaceChildren(...(rows.length ? rows : [el('tr', {}, el('td', { class: 'empty', colSpan: 6 }, 'Chưa có khoá nào.'))]));
}

function openKeyForm(key) {
  editingKey = key || null;
  keyForm.reset();
  keyForm.hidden = false;
  $('[data-title]', keyForm).textContent = key ? `Sửa khoá ${key.name}` : 'Tạo khoá';
  keyForm.name.value = key ? key.name : '';
  keyForm.canWrite.checked = key ? key.canWrite : false;
  const checks = connections.map((conn) =>
    el('label', {},
      el('input', { type: 'checkbox', value: conn.id, checked: Boolean(key && key.connections.includes(conn.id)) }),
      `${conn.name} (${MODE_LABEL[conn.mode]})`,
    ),
  );
  $('[data-conn-checks]', keyForm).replaceChildren(...(checks.length ? checks : [el('p', { class: 'hint' }, 'Chưa có kết nối nào: thêm kết nối trước.')]));
  $('[data-error]', keyForm).textContent = '';
  keyForm.scrollIntoView({ behavior: 'smooth' });
}

$('[data-cancel]', keyForm).addEventListener('click', () => (keyForm.hidden = true));

keyForm.addEventListener('submit', (event) => {
  event.preventDefault();
  busy(keyForm.querySelector('button[type=submit]'), $('[data-error]', keyForm), async () => {
    const body = {
      name: keyForm.name.value,
      canWrite: keyForm.canWrite.checked,
      connections: $$('[data-conn-checks] input:checked', keyForm).map((input) => input.value),
    };
    if (editingKey) {
      await api('PATCH', `/api/keys/${encodeURIComponent(editingKey.id)}`, body);
      toast('Đã lưu khoá.');
    } else {
      const { secret } = await api('POST', '/api/keys', body);
      $('#key-secret [data-secret]').textContent = secret;
      $('#key-secret').hidden = false;
    }
    keyForm.hidden = true;
    await refreshAll();
  });
});

$('#key-secret [data-copy-secret]').addEventListener('click', () => copyText($('#key-secret [data-secret]').textContent));
$('#key-secret [data-close-secret]').addEventListener('click', () => {
  $('#key-secret [data-secret]').textContent = '';
  $('#key-secret').hidden = true;
});

async function deleteKey(key) {
  if (!confirm(`Xoá khoá "${key.name}"? App đang dùng khoá này mất quyền ngay lập tức. Không hoàn tác được.`)) return;
  await busy(null, null, async () => {
    await api('DELETE', `/api/keys/${encodeURIComponent(key.id)}`);
    toast('Đã xoá khoá.');
    await refreshAll();
  });
}

$('#key-new').addEventListener('click', () => openKeyForm(null));

// ---------- Nhật ký ----------

const TOOL_LABEL = { query: 'Đọc', execute: 'Ghi', schema: 'Cấu trúc', test: 'Thử', put: 'Lưu kết nối', delete: 'Xoá kết nối' };

function renderLogFilters() {
  const fill = (select, items, label) => {
    const current = select.value;
    select.replaceChildren(el('option', { value: '' }, 'Tất cả'), ...items.map((item) => el('option', { value: item.id }, label(item))));
    select.value = items.some((item) => item.id === current) ? current : '';
  };
  fill($('#log-conn'), connections, (conn) => conn.name);
  fill($('#log-key'), keys, (key) => key.name);
}

async function loadLogs() {
  await busy($('#log-refresh'), null, async () => {
    const params = new URLSearchParams();
    if ($('#log-conn').value) params.set('connection', $('#log-conn').value);
    if ($('#log-key').value) params.set('key', $('#log-key').value);
    const entries = await api('GET', `/api/logs?${params}`);
    const rows = entries.map((entry) =>
      el('tr', {},
        el('td', {}, formatTime(entry.at)),
        el('td', {}, connections.find((conn) => conn.id === entry.connection)?.name || entry.connection),
        el('td', {}, TOOL_LABEL[entry.tool] || entry.tool),
        el('td', {}, entry.actor?.kind === 'key' ? entry.actor.keyName : 'Quản trị'),
        el('td', { class: 'sql' }, entry.sql || (entry.changed ? `Đổi: ${entry.changed.join(', ')}` : '')),
        el('td', {}, entry.rows ?? entry.rowsAffected ?? ''),
        el('td', {}, entry.ms),
        el('td', {}, [entry.error, entry.escaped ? '(lệnh đã thoát giao dịch)' : '', entry.rollbackError].filter(Boolean).join(' ')),
      ),
    );
    $('#log-rows').replaceChildren(...(rows.length ? rows : [el('tr', {}, el('td', { class: 'empty', colSpan: 8 }, 'Chưa có dòng nào.'))]));
  });
}

$('#log-refresh').addEventListener('click', loadLogs);
$('#log-conn').addEventListener('change', loadLogs);
$('#log-key').addEventListener('change', loadLogs);

// ---------- Cài đặt ----------

const clientConfig = JSON.stringify({ mcpServers: { sql: { type: 'http', url: `${location.origin}/mcp` } } }, null, 2);
$('#client-config').textContent = clientConfig;
$('#copy-config').addEventListener('click', () => copyText(clientConfig));

$('#password-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const form = event.target;
  busy(form.querySelector('button'), $('[data-error]', form), async () => {
    if (form.next.value !== form.again.value) throw new Error('Hai lần nhập mật khẩu mới không khớp.');
    csrf = (await api('POST', '/api/password', { current: form.current.value, next: form.next.value })).csrf;
    form.reset();
    toast('Đã đổi mật khẩu.');
  });
});

boot().catch((error) => toast(error.message));
