// 錯誤回報後台的網頁（/admin/）。只有通過 Cloudflare Access 驗證後，Worker 才會送出這些內容。
// 報告內容來自任何人，畫面一律用 textContent 放進去，不當成 HTML。

export const ADMIN_HTML = `<!doctype html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>CopyC 錯誤回報後台</title>
<link rel="icon" href="/assets/logo.svg" type="image/svg+xml">
<link rel="stylesheet" href="/admin/app.css">
</head>
<body>
<header class="top">
  <div class="brand"><img src="/assets/logo.svg" alt="" width="28" height="28"><b>CopyC 錯誤回報後台</b></div>
  <span class="who" id="who"></span>
</header>
<main>
  <p class="banner" id="mail" hidden></p>
  <nav class="tabs" id="tabs">
    <button data-f="unread" class="on">未讀</button>
    <button data-f="hidden">未公開</button>
    <button data-f="seen">✗ 已看到</button>
    <button data-f="fixed">✓ 已解決</button>
    <button data-f="all">全部</button>
  </nav>
  <p class="hint">新問題預設「未公開」。按「✗ 已看到」或「✓ 已解決」後，會出現在官網的 <a href="/issues/" target="_blank" rel="noopener">問題列表</a>；只會公開標題、平台、版本、次數與狀態。</p>
  <section id="list" class="list"></section>
  <section id="detail" class="detail" hidden>
    <button class="back" id="back">← 回到列表</button>
    <h2 id="d-title"></h2>
    <div class="actions" id="d-actions"></div>
    <div id="reports" class="reports"></div>
  </section>
  <section id="report" class="detail" hidden>
    <button class="back" id="back2">← 回到這個問題</button>
    <h2 id="r-title"></h2>
    <dl id="r-meta" class="meta"></dl>
    <h3>問題簡述</h3><p id="r-desc" class="pre"></p>
    <h3>錯誤訊息</h3><p id="r-msg" class="pre"></p>
    <h3>日誌 <button class="small" id="r-copy">複製</button></h3>
    <pre id="r-log"></pre>
  </section>
</main>
<script src="/admin/app.js" defer></script>
</body>
</html>`;

export const ADMIN_CSS = `
:root { color-scheme: light dark; --bg:#f6f1ea; --card:#fff; --ink:#2a1c14; --mute:#7a6a5e; --line:#e6dccf; --brand:#10b981; --red:#dc2626; --amber:#d97706; }
@media (prefers-color-scheme: dark) { :root { --bg:#1b1410; --card:#271d17; --ink:#f3ebe2; --mute:#b3a395; --line:#3a2d25; } }
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body { margin:0; background:var(--bg); color:var(--ink); font:15px/1.55 system-ui, -apple-system, "Noto Sans TC", sans-serif; }
.top { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:14px 20px; border-bottom:1px solid var(--line); }
.brand { display:flex; align-items:center; gap:10px; }
.who { color:var(--mute); font-size:13px; }
main { max-width:1000px; margin:0 auto; padding:16px 20px 60px; }
.banner { background:#fff4e5; color:#7a4a00; border:1px solid #f3d19c; padding:10px 14px; border-radius:12px; }
@media (prefers-color-scheme: dark) { .banner { background:#3a2a12; color:#f5d08a; border-color:#5a4520; } }
.tabs { display:flex; flex-wrap:wrap; gap:8px; margin:6px 0 8px; }
.tabs button, .actions button, .back, .small { font:inherit; border:1px solid var(--line); background:var(--card); color:var(--ink); border-radius:10px; padding:6px 12px; cursor:pointer; }
.tabs button.on { background:var(--ink); color:var(--bg); border-color:var(--ink); }
.hint { color:var(--mute); font-size:13px; }
.hint a { color:inherit; }
.list { display:grid; gap:10px; }
.row { display:grid; grid-template-columns:1fr auto; gap:6px 14px; align-items:center; background:var(--card); border:1px solid var(--line); border-radius:14px; padding:12px 14px; cursor:pointer; }
.row:hover { border-color:var(--brand); }
.row .t { font-weight:700; }
.row .sub { color:var(--mute); font-size:13px; grid-column:1; }
.row .right { grid-row:1 / span 2; grid-column:2; display:flex; gap:8px; align-items:center; }
.badge { font-size:12px; font-weight:700; padding:2px 8px; border-radius:999px; border:1px solid var(--line); white-space:nowrap; }
.badge.hidden { color:var(--mute); }
.badge.seen { color:var(--red); border-color:var(--red); }
.badge.fixed { color:var(--brand); border-color:var(--brand); }
.badge.unread { background:var(--amber); color:#fff; border-color:var(--amber); }
.count { font-weight:800; font-variant-numeric:tabular-nums; }
.detail h2 { margin:14px 0 8px; }
.actions { display:flex; flex-wrap:wrap; gap:8px; margin-bottom:14px; }
.actions button.on { outline:2px solid var(--brand); }
.actions .danger { color:var(--red); border-color:var(--red); margin-left:auto; }
.reports { display:grid; gap:8px; }
.rep { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:10px 12px; cursor:pointer; }
.rep:hover { border-color:var(--brand); }
.rep .sub { color:var(--mute); font-size:13px; }
.meta { display:grid; grid-template-columns:auto 1fr; gap:4px 14px; }
.meta dt { color:var(--mute); }
.meta dd { margin:0; word-break:break-all; }
.pre { white-space:pre-wrap; word-break:break-word; background:var(--card); border:1px solid var(--line); border-radius:10px; padding:10px 12px; }
pre { background:#120d0a; color:#e9e1d8; padding:12px 14px; border-radius:12px; overflow:auto; max-height:60vh; font-size:12.5px; white-space:pre-wrap; word-break:break-all; }
.empty { color:var(--mute); padding:30px 0; text-align:center; }
`;

export const ADMIN_JS = `
const $ = (s) => document.querySelector(s);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const fmt = (ms) => new Date(ms).toLocaleString('zh-TW', { hour12: false });
const STATUS = { hidden: '未公開', seen: '✗ 已看到', fixed: '✓ 已解決' };
const PLATFORM = { windows: 'Windows', macos: 'Mac', linux: 'Linux', android: 'Android', ios: 'iPhone／iPad' };
let data = null;
let filter = 'unread';
let current = null;

async function api(path, body) {
  const res = await fetch('/admin/api/' + path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
  if (!res.ok) throw new Error(res.status + ' ' + (await res.text()));
  return res.json();
}

function banner() {
  const m = data.mail;
  const b = $('#mail');
  let text = '';
  if (!m.ready) text = 'Email 通知還沒設定：報告照常收進來，但不會寄信。設定方式見 GitHub 的 docs/error-reports.md。';
  else if (m.error) text = '上次寄信失敗（' + fmt(m.error.at) + '）：' + m.error.message;
  if (m.pendingDigest) text += (text ? '　' : '') + '有 ' + m.pendingDigest + ' 則報告會在下一個整點合成摘要寄出。';
  b.textContent = text;
  b.hidden = !text;
}

function renderList() {
  const list = $('#list');
  list.replaceChildren();
  const rows = data.issues.filter((i) => filter === 'all' || (filter === 'unread' ? i.unread > 0 : i.status === filter));
  if (!rows.length) { list.append(el('p', 'empty', '沒有問題')); return; }
  for (const i of rows) {
    const row = el('div', 'row');
    row.append(el('div', 't', i.title));
    const right = el('div', 'right');
    if (i.unread) right.append(el('span', 'badge unread', i.unread + ' 則新報告'));
    right.append(el('span', 'badge ' + i.status, STATUS[i.status]));
    right.append(el('span', 'count', '×' + i.count));
    row.append(right);
    row.append(el('div', 'sub', i.kind + ' / ' + i.code + '　最新版本 ' + i.last_version + '　最後一次 ' + fmt(i.last_at) + '　第一次 ' + fmt(i.first_at)));
    row.addEventListener('click', () => openIssue(i.sig));
    list.append(row);
  }
}

function show(id) {
  for (const s of ['#list', '#detail', '#report']) $(s).hidden = s !== id;
  $('#tabs').hidden = id !== '#list';
  document.querySelector('.hint').hidden = id !== '#list';
}

async function openIssue(sig) {
  current = data.issues.find((i) => i.sig === sig);
  if (!current) return;
  $('#d-title').textContent = current.title + '　×' + current.count;
  const actions = $('#d-actions');
  actions.replaceChildren();
  for (const [status, label] of Object.entries({ hidden: '不公開', seen: '✗ 已看到（公開）', fixed: '✓ 已解決（公開）' })) {
    const b = el('button', current.status === status ? 'on' : '', label);
    b.addEventListener('click', async () => { await api('status', { sig, status }); await reload(); openIssue(sig); });
    actions.append(b);
  }
  const del = el('button', 'danger', '刪除這個問題與所有報告');
  del.addEventListener('click', async () => {
    if (!confirm('確定刪除？這個問題和它的所有報告都會刪掉，無法復原。')) return;
    await api('delete', { sig }); await reload(); show('#list'); setHash('');
  });
  actions.append(del);
  const box = $('#reports');
  box.replaceChildren(el('p', 'empty', '載入中…'));
  show('#detail');
  setHash('issue-' + encodeURIComponent(sig));
  if (current.unread) { await api('read', { sig }); current.unread = 0; }
  const reports = await api('reports?sig=' + encodeURIComponent(sig));
  box.replaceChildren();
  for (const r of reports) {
    const rep = el('div', 'rep');
    rep.append(el('div', 't', fmt(r.at) + '　' + r.version + '　' + (r.email || '匿名')));
    rep.append(el('div', 'sub', (r.description ? '簡述：' + r.description.slice(0, 120) + '　' : '') + (r.message || '').slice(0, 160)));
    rep.addEventListener('click', () => openReport(r.id));
    box.append(rep);
  }
  if (!reports.length) box.append(el('p', 'empty', '報告已超過 90 天被刪除'));
}

async function openReport(id) {
  const r = await api('report?id=' + id);
  if (!r) return;
  current = data.issues.find((i) => i.sig === r.sig) ?? current;
  $('#r-title').textContent = (current ? current.title : r.code) + '　#' + r.id;
  const meta = $('#r-meta');
  meta.replaceChildren();
  const add = (k, v) => { meta.append(el('dt', '', k), el('dd', '', v || '—')); };
  add('時間', fmt(r.at)); add('平台', PLATFORM[r.platform] || r.platform); add('版本', r.version); add('系統', r.os);
  add('代碼', r.kind + ' / ' + r.code); add('裝置', r.device); add('使用者 email', r.email || '匿名'); add('語言', r.lang);
  $('#r-desc').textContent = r.description || '（沒有填）';
  $('#r-msg').textContent = r.message || '—';
  $('#r-log').textContent = r.log || '（沒有日誌）';
  show('#report');
  setHash('report-' + r.id);
}

function setHash(h) {
  routing = true;
  history.replaceState(null, '', h ? '#' + h : location.pathname);
  routing = false;
}

async function reload() {
  data = await api('overview');
  $('#who').textContent = data.who || '';
  banner();
  renderList();
}

$('#tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  filter = b.dataset.f;
  for (const x of document.querySelectorAll('#tabs button')) x.classList.toggle('on', x === b);
  renderList();
});
$('#back').addEventListener('click', async () => { show('#list'); setHash(''); await reload(); });
$('#back2').addEventListener('click', () => current && openIssue(current.sig));
$('#r-copy').addEventListener('click', () => navigator.clipboard.writeText($('#r-log').textContent));

function route() {
  const h = location.hash.slice(1);
  if (h.startsWith('report-')) openReport(Number(h.slice(7)));
  else if (h.startsWith('issue-')) openIssue(decodeURIComponent(h.slice(6)));
  else show('#list');
}
let routing = false;
window.addEventListener('hashchange', () => { if (!routing) route(); });

(async () => {
  try { await reload(); } catch (e) { $('#list').replaceChildren(el('p', 'empty', '讀取失敗：' + e.message)); return; }
  route();
})();
`;
