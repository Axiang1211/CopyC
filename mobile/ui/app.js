// CopyC Android 的畫面：登入、把剪貼簿傳到電腦、最近／歷史紀錄（可搜尋與分類篩選）、設定。
// 文字在 i18n.js（T、LANG、LOCALE）。
const { invoke } = window.__TAURI__.core;
/** 伺服器開通「用 Apple 登入」了沒（見下方 apple_available）；還沒開通就不顯示 Apple 的按鈕。 */
let appleOk = false;
const { listen } = window.__TAURI__.event;
const $ = (s) => document.querySelector(s);
const bridge = window.CopyCAndroid;

document.documentElement.lang = LANG;
document.querySelectorAll('[data-i18n]').forEach((el) => {
  const v = T[el.dataset.i18n];
  if (typeof v === 'string') el.textContent = v;
});
document.querySelectorAll('[data-i18n-placeholder]').forEach((el) => (el.placeholder = T[el.dataset.i18nPlaceholder]));
document.querySelectorAll('[data-i18n-label]').forEach((el) => el.setAttribute('aria-label', T[el.dataset.i18nLabel]));
// 頁尾顯示版本號（例如「CopyC for Android · v1.3.0」）
invoke('plugin:app|version')
  .then((v) => ($('#foot').textContent = `${T.foot} · v${v}`))
  .catch(() => {});

/* ---------------- 小工具 ---------------- */

let toastTimer = 0;
function toast(text) {
  const el = $('#toast');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
}

const errText = (e) => T.err[typeof e === 'string' ? e : ''] ?? T.err.network;

const timeText = (at) => {
  const d = new Date(at);
  const today = new Date().toDateString() === d.toDateString();
  return today
    ? d.toLocaleTimeString(LOCALE, { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString(LOCALE, { month: 'short', day: 'numeric' });
};

/** 和電腦版一樣的分類規則（驗證碼優先：4～8 位純數字）。 */
function category(text) {
  const s = text.trim();
  if (/^\d{4,8}$/.test(s)) return 'code';
  if (/^(https?:\/\/|www\.)\S+$/i.test(s)) return 'link';
  if (/^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(s) || /^(rgba?|hsla?)\(.+\)$/i.test(s)) return 'color';
  if (s.length <= 254 && /^(mailto:)?[\w.+-]+@[\w-]+(\.[\w-]+)+$/.test(s)) return 'email';
  const digits = (s.match(/\d/g) ?? []).length;
  if (/^(tel:)?\+?[\d\s().-]{7,24}$/.test(s) && !/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$/.test(s) && digits >= 7 && digits <= 15) {
    return 'phone';
  }
  return 'text';
}

const CHECK = 'M5 12.5 10 17 19 7';
function svgIcon(d) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', d);
  svg.append(path);
  return svg;
}

/** 一則內容的列表項目。 */
function row(clip, meta) {
  const li = document.createElement('li');
  const text = document.createElement('div');
  text.className = 'text';
  text.textContent = clip.text;
  const info = document.createElement('div');
  info.className = `meta${clip.incoming ? ' in' : ''}`;
  info.textContent = meta;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'copy press';
  btn.textContent = T.copy;
  let undo = 0;
  btn.addEventListener('click', async () => {
    if (!(await invoke('write_clipboard', { text: clip.text }).catch(() => false))) return;
    // 回應落在手指底下：按鈕自己變成「已複製」
    btn.classList.add('done');
    btn.replaceChildren(svgIcon(CHECK), T.copiedShort);
    clearTimeout(undo);
    undo = setTimeout(() => {
      btn.classList.remove('done');
      btn.textContent = T.copy;
    }, 1400);
  });
  li.append(text, btn, info);
  return li;
}

/* ---------------- 分頁 ---------------- */

const TABS = ['recent', 'files', 'history', 'settings'];
function selectTab(name) {
  $('#page-title').textContent = T[`tab.${name}`];
  $('#panel-member').hidden = true;
  for (const t of TABS) {
    $(`#tab-${t}`).setAttribute('aria-selected', String(t === name));
    $(`#panel-${t}`).hidden = t !== name;
  }
  if (name === 'history') loadHistory(true);
  if (name === 'files') refreshFiles();
}
TABS.forEach((t) => $(`#tab-${t}`).addEventListener('click', () => selectTab(t)));
$('#page-title').textContent = T['tab.recent'];

/* ---------------- 最近：這支手機收到與送出的（只存在手機上） ---------------- */

const RECENT_KEY = 'copyc-recent';
const RECENT_MAX = 50;
let recent = [];
try {
  recent = JSON.parse(localStorage.getItem(RECENT_KEY)) ?? [];
} catch {
  recent = [];
}

function addRecent(clip) {
  recent = [clip, ...recent.filter((r) => !(r.text === clip.text && r.incoming === clip.incoming))].slice(0, RECENT_MAX);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(recent));
  } catch {}
  renderRecent();
}

function renderRecent() {
  $('#list').replaceChildren(
    ...recent.map((c) => row(c, `${c.incoming ? T.from(c.device) : T.sent} · ${timeText(c.at)}`)),
  );
  $('#empty').hidden = recent.length > 0;
}

/* ---------------- 歷史紀錄：各電腦備份到 Google Drive 的 ---------------- */

const CATS = ['all', 'text', 'link', 'email', 'phone', 'code', 'color'];
const PAGE = 50;
let history = [];
let histCat = 'all';
let histShown = PAGE;
let histLoading = false;
let histLoadedAt = 0;

function renderChips() {
  const counts = { all: history.length };
  for (const h of history) counts[h.cat] = (counts[h.cat] ?? 0) + 1;
  $('#chips').replaceChildren(
    ...CATS.filter((c) => c === 'all' || counts[c] || c === histCat).map((c) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `chip press${c === histCat ? ' on' : ''}`;
      b.setAttribute('aria-pressed', String(c === histCat));
      const tick = document.createElement('span');
      tick.className = 'tick';
      tick.append(svgIcon(CHECK));
      const n = document.createElement('span');
      n.className = 'n';
      n.textContent = counts[c] ?? 0;
      b.append(tick, T[`cat.${c}`], n);
      b.addEventListener('click', () => {
        if (histCat === c) return;
        histCat = c;
        histShown = PAGE;
        // 先讓標籤自己長出對勾，再更新列表
        document.querySelectorAll('#chips .chip').forEach((x) => {
          x.classList.toggle('on', x === b);
          x.setAttribute('aria-pressed', String(x === b));
        });
        setTimeout(renderHistory, 240);
      });
      return b;
    }),
  );
}

function renderHistory() {
  renderChips();
  const q = $('#search').value.trim().toLowerCase();
  const matches = history.filter((h) => (histCat === 'all' || h.cat === histCat) && (!q || h.text.toLowerCase().includes(q)));
  $('#hist-list').replaceChildren(...matches.slice(0, histShown).map((h) => row(h, `${T.from(h.device)} · ${timeText(h.at)}`)));
  $('#hist-more').hidden = matches.length <= histShown;
  const state = $('#hist-state');
  if (histLoading && !history.length) state.textContent = T['hist.loading'];
  else if (!history.length) state.textContent = T['hist.empty'];
  else if (!matches.length) state.textContent = T['hist.none'];
  else state.textContent = histLoading ? T['hist.loading'] : T['hist.count'](matches.length);
}

const withCat = (items) => items.map((h) => ({ ...h, cat: category(h.text) }));

async function loadHistory(refresh) {
  if (!history.length) history = withCat(await invoke('history_cached').catch(() => []));
  renderHistory();
  // 每次打開分頁最多一分鐘更新一次
  if (!refresh || histLoading || Date.now() - histLoadedAt < 60_000) return;
  histLoading = true;
  renderHistory();
  try {
    history = withCat(await invoke('history_refresh'));
    histLoadedAt = Date.now();
  } catch (e) {
    toast(errText(e));
  }
  histLoading = false;
  renderHistory();
}

$('#search').addEventListener('input', () => {
  histShown = PAGE;
  renderHistory();
});
$('#hist-more').addEventListener('click', () => {
  histShown += PAGE;
  renderHistory();
});

/* ---------------- 狀態與設定 ---------------- */

let status = null;
let lastError = null;

async function refresh() {
  status = await invoke('status').catch(() => null);
  if (!status) return;
  const signingIn = status.signingIn;
  $('#unavailable').hidden = status.available;
  $('#signed-out').hidden = !status.available || status.signedIn;
  $('#sign-in').disabled = signingIn;
  $('#sign-in-spin').hidden = !signingIn;
  $('#sign-in-text').textContent = signingIn ? T['out.signingIn'] : T['out.signIn'];
  $('#signed-in').hidden = !status.signedIn;
  document.body.classList.toggle('signed', !!status.signedIn); // 底部導覽列要讓出空間
  const pill = $('#pill');
  pill.hidden = !status.signedIn;
  // 只顯示最好的那條路：同一個 Wi-Fi 直連 → 藍牙 → 雲端（中繼）
  const route = status.prefs.lan && status.lanPeers ? 'wifi'
    : status.prefs.ble && status.blePeers ? 'ble'
    : status.live === 'on' ? 'cloud'
    : status.live;
  pill.classList.toggle('on', route === 'wifi' || route === 'cloud');
  pill.classList.toggle('ble', route === 'ble');
  $('#pill-text').textContent = T.live[route] ?? T.live.off;
  const nameInput = $('#device-name');
  if (document.activeElement !== nameInput) nameInput.value = status.customName ?? '';
  nameInput.placeholder = status.systemName ?? '';
  if (status.signedIn) $('#account').textContent = T.signedInAs(status.email ?? '');
  $('#send').disabled = status.live !== 'on' && !status.lanPeers && !status.blePeers;
  $('#pref-bg').checked = status.prefs.background;
  $('#pref-lan').checked = status.prefs.lan;
  $('#pref-ble').checked = !!status.prefs.ble;
  $('#pref-reports').checked = status.prefs.errorReports !== false;
  // 藍牙：沒有權限（或藍牙關著）時提示；連上電腦時顯示幾台
  const bleNote = $('#ble-note');
  const bleNeed = status.prefs.ble && bridge && !bridge.hasBluetooth?.();
  bleNote.hidden = !status.prefs.ble || (!bleNeed && !status.blePeers);
  bleNote.textContent = bleNeed ? T['set.blePerm'] : T['set.blePeers'](status.blePeers);
  $('#pref-remote').value = String(status.prefs.remoteMb ?? 100);
  const needPerm = status.prefs.lan && bridge && !bridge.hasLocalNetwork();
  const note = $('#lan-note');
  note.hidden = !status.prefs.lan || (!needPerm && !status.lanPeers);
  note.textContent = needPerm ? T['set.lanPerm'] : T['set.lanPeers'](status.lanPeers);
  renderAccount();
  if (status.error && status.error !== lastError) toast(errText(status.error));
  lastError = status.error;
  if (status.live === 'on' || status.lanPeers || status.blePeers) runPending();
}

// 裝置名稱：按完成或離開欄位時儲存，空白＝用手機的名稱
{
  const nameInput = $('#device-name');
  const save = () => {
    const name = nameInput.value.trim().slice(0, 40);
    if (status && name !== (status.customName ?? '')) invoke('set_device_name', { name }).then(refresh, () => {});
  };
  nameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') nameInput.blur();
  });
  nameInput.addEventListener('blur', save);
}

/* ---------------- 下拉重新整理（在頁面最上方往下拉） ---------------- */

{
  const ptr = $('#ptr');
  const svg = ptr.querySelector('svg');
  const PULL = 72; // 拉超過這個距離放開就重新整理
  let startY = null;
  let pull = 0;
  let busy = false;
  const place = (y, back) => {
    ptr.classList.toggle('is-back', back);
    ptr.style.transform = `translateY(${y - 8}px)`;
    ptr.style.opacity = String(Math.min(1, y / PULL));
  };
  addEventListener('touchstart', (e) => {
    // 只在頁面最上方、沒有打開語言選單、不是在輸入框裡時才開始
    if (busy || scrollY > 0 || e.touches.length !== 1 || document.body.classList.contains('sheet-open')) return;
    if (e.target.closest('input, textarea, select, .chips')) return;
    startY = e.touches[0].clientY;
    pull = 0;
  }, { passive: true });
  addEventListener('touchmove', (e) => {
    if (startY == null) return;
    const dy = e.touches[0].clientY - startY;
    if (dy <= 0 || scrollY > 0) {
      if (pull) place(0, true);
      pull = 0;
      return;
    }
    pull = Math.min(110, dy * 0.5);
    place(pull, false);
    svg.style.transform = `rotate(${pull * 4}deg)`;
  }, { passive: true });
  addEventListener('touchend', async () => {
    if (startY == null) return;
    startY = null;
    if (pull < PULL) {
      place(0, true);
      pull = 0;
      return;
    }
    busy = true;
    pull = 0;
    svg.style.transform = '';
    place(PULL, true);
    ptr.classList.add('is-spinning');
    await pullRefresh();
    ptr.classList.remove('is-spinning');
    place(0, true);
    busy = false;
  });
}

/** 重新讀取：連線、附近的電腦、裝置清單、收件匣與目前這一頁的資料。 */
async function pullRefresh() {
  const started = Date.now();
  await invoke('refresh_all').catch(() => {});
  const tab = TABS.find((t) => !$(`#panel-${t}`).hidden);
  if (tab === 'history') histLoadedAt = 0;
  await Promise.all([refresh(), refreshFiles(), tab === 'history' ? loadHistory(true) : null].map((p) => Promise.resolve(p).catch(() => {})));
  // 背景的檢查需要一點時間：至少轉一秒，之後再讀一次結果
  await new Promise((r) => setTimeout(r, Math.max(0, 1000 - (Date.now() - started)) + 500));
  await Promise.all([refresh(), refreshFiles()].map((p) => Promise.resolve(p).catch(() => {})));
}

function savePrefs() {
  invoke('set_prefs', {
    prefs: {
      background: $('#pref-bg').checked,
      lan: $('#pref-lan').checked,
      ble: $('#pref-ble').checked,
      remoteMb: Number($('#pref-remote').value) || 100,
      errorReports: $('#pref-reports').checked,
    },
  });
}

$('#pref-bg').addEventListener('change', (e) => {
  if (e.target.checked) bridge?.requestNotifications();
  savePrefs();
});
$('#pref-lan').addEventListener('change', (e) => {
  if (e.target.checked && bridge && !bridge.hasLocalNetwork()) bridge.requestLocalNetwork();
  savePrefs();
});
$('#pref-reports').addEventListener('change', savePrefs);
$('#pref-ble').addEventListener('change', (e) => {
  if (e.target.checked && bridge && !bridge.hasBluetooth?.()) bridge.requestBluetooth?.();
  savePrefs();
});

/* ---------------- 語言（Select：8 個固定選項選一個，選了馬上套用） ---------------- */

const langSheet = $('#lang-sheet');
function closeLangSheet() {
  document.body.classList.remove('sheet-open');
  setTimeout(() => (langSheet.hidden = true), 380);
}
function openLangSheet() {
  langSheet.hidden = false;
  requestAnimationFrame(() => requestAnimationFrame(() => document.body.classList.add('sheet-open')));
  $('#lang-options [aria-selected="true"]')?.focus();
}

// 只有 Android 上才能換（電腦上開發時沒有 bridge）
if (bridge?.setLanguage) {
  const current = APP_LANG.split(',')[0];
  const options = [['', T['set.langSystem']], ...Object.entries(LANG_NAMES)];
  const currentName = options.find(([tag]) => tag === current)?.[1] ?? T['set.langSystem'];
  document.querySelectorAll('.lang-name').forEach((el) => (el.textContent = currentName));
  $('#lang-options').replaceChildren(
    ...options.map(([tag, name]) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'option press';
      b.setAttribute('role', 'option');
      b.setAttribute('aria-selected', String(tag === current));
      if (tag) b.lang = tag;
      const label = document.createElement('span');
      label.textContent = name;
      b.append(label, svgIcon(CHECK));
      b.addEventListener('click', () => {
        if (tag === current) return closeLangSheet();
        $('#lang-options [aria-selected="true"]')?.setAttribute('aria-selected', 'false');
        b.setAttribute('aria-selected', 'true');
        bridge.setLanguage(tag);
        closeLangSheet();
        // 選單收好、系統記住新語言之後，用新語言重新載入畫面
        setTimeout(() => location.reload(), 420);
      });
      return b;
    }),
  );
  document.querySelectorAll('.lang-open').forEach((el) => el.addEventListener('click', openLangSheet));
  $('.sheet-scrim').addEventListener('click', closeLangSheet);
  document.querySelectorAll('.lang-setting, .lang-foot').forEach((el) => (el.hidden = false));
}

/* ---------------- CopyC 帳號：Apple 登入、登入方式、加密金鑰 ---------------- */

const PROVIDERS = { google: 'Google', apple: 'Apple' };

/** 需要按兩次的按鈕（解除綁定、刪除帳號、建立新金鑰）。 */
function confirmTap(btn, label, confirmText, action) {
  let armed = 0;
  btn.textContent = label;
  btn.addEventListener('click', () => {
    if (!armed) {
      btn.textContent = confirmText;
      armed = setTimeout(() => {
        armed = 0;
        btn.textContent = label;
      }, 3000);
      return;
    }
    clearTimeout(armed);
    armed = 0;
    btn.textContent = label;
    action();
  });
}

const formatCode = (code) => String(code ?? '').replace(/^(\d{3})(\d{3})$/, '$1 $2');

function textEl(tag, text, cls) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  el.textContent = text;
  return el;
}

async function run(cmd, args) {
  try {
    await invoke(cmd, args);
  } catch (e) {
    if (e !== 'cancelled') toast(errText(e));
  }
  refresh();
}

function renderAccount() {
  const signed = Boolean(status?.signedIn);
  renderMember();
  // 登入完成（例如從 Apple 的網頁跳回來）：收起登入方式的選單
  const sheet = $('#signin-sheet');
  if (signed && !sheet.hidden) {
    document.body.classList.remove('sheet-open');
    setTimeout(() => (sheet.hidden = true), 380);
  }
  const card = $('#account-card');
  card.hidden = !signed || !status.account;
  if (!card.hidden) {
    const ids = status.identities ?? [];
    $('#id-list').replaceChildren(
      ...['google', 'apple']
        // Apple 登入還沒開通時，不顯示「綁定 Apple」
        .filter((provider) => provider !== 'apple' || appleOk || ids.some((i) => i.provider === 'apple'))
        .map((provider) => {
        const id = ids.find((i) => i.provider === provider);
        const row = document.createElement('div');
        row.className = `id-row${id ? '' : ' is-unlinked'}`;
        row.append(textEl('b', PROVIDERS[provider]), textEl('span', id ? id.email ?? '' : ''));
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'press btn ghost small';
        if (!id) {
          btn.textContent = T[provider === 'google' ? 'acct.linkGoogle' : 'acct.linkApple'];
          btn.addEventListener('click', provider === 'google' ? signInGoogle : signInApple);
          row.append(btn);
        } else if (ids.length > 1) {
          confirmTap(btn, T['acct.unlink'], T['acct.confirm'], () => run('unlink', { provider }));
          row.append(btn);
        }
        return row;
      }),
    );
  }
  // 這支沒有登入 Google：Drive 的功能（歷史紀錄、跨網路傳檔）停用
  const noDrive = signed && status.account && !status.drive;
  $('#no-drive').hidden = !noDrive;
  $('#use-google').hidden = !noDrive || (status.identities ?? []).every((i) => i.provider !== 'google');
  $('#delete-account').hidden = !signed || !status.account;
  $('#delete-account-desc').hidden = !signed || !status.account;

  // 這支還沒有加密金鑰／其他裝置請求金鑰
  const alerts = [];
  const key = status?.key?.state;
  if (signed && !status.drive && (key === 'waiting' || key === 'denied')) {
    const c = document.createElement('section');
    c.className = 'card key-card';
    if (key === 'waiting') {
      c.append(textEl('h3', T['key.waitTitle']), textEl('p', T['key.waitDesc']), textEl('p', T['key.code'], 'hint'), textEl('div', formatCode(status.key.code), 'code'));
      const reset = document.createElement('button');
      reset.type = 'button';
      reset.className = 'press btn ghost small';
      confirmTap(reset, T['key.reset'], T['key.resetConfirm'], () => run('key_reset'));
      c.append(reset);
    } else {
      c.append(textEl('p', T['key.denied']));
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'press btn ghost small';
      retry.textContent = T['key.retry'];
      retry.addEventListener('click', () => run('key_retry'));
      c.append(retry);
    }
    alerts.push(c);
  }
  for (const a of signed ? status.approvals ?? [] : []) {
    const c = document.createElement('section');
    c.className = 'card key-card';
    c.append(textEl('h3', T['key.approveTitle'](a.name)), textEl('p', T['key.approveDesc'](formatCode(a.code))), textEl('div', formatCode(a.code), 'code'));
    const btns = document.createElement('div');
    btns.className = 'btns';
    const deny = document.createElement('button');
    deny.type = 'button';
    deny.className = 'press btn ghost';
    deny.textContent = T['key.deny'];
    deny.addEventListener('click', () => run('key_answer', { id: a.id, allow: false }));
    const allow = document.createElement('button');
    allow.type = 'button';
    allow.className = 'press btn primary';
    allow.textContent = T['key.allow'];
    allow.addEventListener('click', () => run('key_answer', { id: a.id, allow: true }));
    btns.append(deny, allow);
    c.append(btns);
    alerts.push(c);
  }
  $('#key-alerts').replaceChildren(...alerts);
}

/* ---------------- 會員中心（第二層頁面） ---------------- */

const TIER_NAME = { free: 'Free', plus: 'Plus', pro: 'Pro', max: 'Max' };
const TIERS = [
  ['free', 0, ['member.perk.all']],
  ['plus', 200, ['member.perk.all', 'member.perk.badge', 'member.perk.themes']],
  ['pro', 1000, ['member.perk.all', 'member.perk.badge', 'member.perk.themesAll', 'member.perk.custom']],
  ['max', 5000, ['member.perk.all', 'member.perk.badge', 'member.perk.themesAll', 'member.perk.custom']],
];
const usd = (cents) => new Intl.NumberFormat(LOCALE, { style: 'currency', currency: 'USD' }).format(cents / 100);

function renderMember() {
  const signed = Boolean(status?.signedIn);
  const tier = signed ? status.tier ?? 'free' : 'free';
  const spent = signed ? status.spentCents ?? 0 : 0;
  for (const id of ['#member-card-badge', '#member-badge']) {
    $(id).dataset.tier = tier;
    $(id).textContent = TIER_NAME[tier];
  }
  $('#member-card-desc').textContent = signed ? T['member.spent'](usd(spent)) : T['member.signInShort'];
  $('#member-spent').textContent = T['member.spent'](usd(spent));
  const next = TIERS.find(([, min]) => spent <= min && min > 0);
  $('#member-next').textContent = next ? T['member.next'](usd(next[1] + 1 - spent), TIER_NAME[next[0]]) : T['member.maxed'];
  const prev = [...TIERS].reverse().find(([, min]) => spent > min)?.[1] ?? 0;
  $('#member-bar').style.width = next ? `${Math.min(100, ((spent - prev) / (next[1] + 1 - prev)) * 100)}%` : '100%';
  $('#member-signin').hidden = signed;
  $('#member-account').hidden = !signed;
  $('#tier-list').replaceChildren(
    ...TIERS.map(([id, min, perks]) => {
      const c = document.createElement('section');
      c.className = `card${id === tier ? ' is-current' : ''}`;
      const badge = textEl('span', TIER_NAME[id], 'tier-badge');
      badge.dataset.tier = id;
      const ul = document.createElement('ul');
      for (const k of perks) ul.append(textEl('li', T[k]));
      c.append(badge, textEl('p', T[min ? `member.req.${id}` : 'member.req.free']), ul);
      return c;
    }),
  );
  renderBuy(signed);
}

/* Google Play 的商品：一次性 US$0.99～4.99、每月 US$0.99～2.99（價格顯示當地幣別） */
const ONCE = [[99, 'top.dreamsworld.copyc.tip.1'], [199, 'top.dreamsworld.copyc.tip.2'], [299, 'top.dreamsworld.copyc.tip.3'], [499, 'top.dreamsworld.copyc.tip.4']];
const MONTHLY = [[99, 'top.dreamsworld.copyc.monthly.1'], [199, 'top.dreamsworld.copyc.monthly.2'], [299, 'top.dreamsworld.copyc.monthly.3']];
/** null：還在查；[]：這台不能用 Google Play 付款 */
let products = null;
/** 這個 Google Play 帳號目前的每月支持（含已取消、本期還沒結束的） */
let subs = [];
let buying = false;
const PLAY_SUBS = 'https://play.google.com/store/account/subscriptions';

function openPlaySubs(id) {
  const url = `${PLAY_SUBS}?sku=${encodeURIComponent(id)}&package=top.dreamsworld.copyc`;
  if (bridge?.openWeb) bridge.openWeb(url);
  else window.open(url, '_blank');
}

function renderBuy(signed) {
  const prices = new Map((products ?? []).map((p) => [p.id, p.price]));
  const priceOf = ([cents, id]) => prices.get(id) || usd(cents);
  const buy = (p, monthly) => {
    const [, id] = p;
    const b = textEl('button', monthly ? T['member.perMonth'](priceOf(p)) : priceOf(p), 'press btn ghost');
    b.type = 'button';
    b.disabled = !signed || buying || !prices.has(id);
    b.addEventListener('click', () => buyProduct(id));
    return b;
  };
  $('#buy-once').replaceChildren(...ONCE.map((p) => buy(p, false)));

  // 每月支持：訂閱中只顯示目前的檔位與「取消連續支持」，其他檔位要等取消後才能選
  const sub = signed ? subs.find((s) => s.autoRenewing) ?? subs[0] : null;
  const plan = sub && MONTHLY.find(([, id]) => id === sub.productId);
  $('#sub-current').hidden = !plan;
  if (plan) {
    $('#sub-current-text').textContent = T['member.current'](T['member.perMonth'](priceOf(plan)));
    $('#sub-current-state').hidden = sub.autoRenewing;
    $('#sub-cancel').hidden = !sub.autoRenewing;
    $('#sub-cancel').onclick = () => openPlaySubs(sub.productId);
  }
  const active = plan && sub.autoRenewing;
  $('#buy-monthly').hidden = Boolean(active);
  $('#buy-monthly').replaceChildren(
    ...MONTHLY.map((p) => {
      const b = buy(p, true);
      // 已取消、本期還沒結束的同一個檔位：到 Google Play 恢復訂閱
      if (plan && p[1] === sub.productId) {
        const again = textEl('button', T['member.perMonth'](priceOf(p)), 'press btn ghost');
        again.type = 'button';
        again.addEventListener('click', () => openPlaySubs(p[1]));
        return again;
      }
      return b;
    }),
  );
  $('#member-note').textContent = products && products.length === 0 ? T['member.storeUnavailable'] : T['member.playNote'];
}

async function loadSubs() {
  try {
    subs = await invoke('store_subscriptions');
  } catch {
    subs = [];
  }
  if (!$('#panel-member').hidden) renderBuy(Boolean(status?.signedIn));
}

const STORE_ERR = {
  verifying: 'member.verifying',
  failed: 'member.failed',
  pending: 'member.pending',
  owned: 'member.owned',
  otherAccount: 'member.otherAccount',
  storeUnavailable: 'member.storeUnavailable',
};
const storeErrText = (e) => (STORE_ERR[e] ? T[STORE_ERR[e]] : errText(e));

async function loadProducts() {
  try {
    products = await invoke('store_products');
  } catch {
    products = [];
  }
  if (!$('#panel-member').hidden) renderBuy(Boolean(status?.signedIn));
}

async function buyProduct(id) {
  if (buying) return;
  buying = true;
  renderBuy(true);
  try {
    await invoke('store_buy', { product: id });
    toast(T['member.thanks']);
  } catch (e) {
    if (e !== 'cancelled') toast(storeErrText(e));
  } finally {
    buying = false;
    await refresh();
    await loadSubs();
    renderMember();
  }
}

/** 補交已付款、還沒記上的購買（付款後 App 被關掉、超商付款完成等）。 */
let restoring = false;
async function restorePurchases() {
  if (restoring || !status?.signedIn) return;
  restoring = true;
  try {
    const n = await invoke('store_restore');
    if (n > 0) {
      toast(T['member.restored'](n));
      await refresh();
      if (!$('#panel-member').hidden) renderMember();
    }
  } catch {
    // 下次打開會員中心再試
  } finally {
    restoring = false;
  }
}

function openMember() {
  renderMember();
  if (products === null || products.length === 0) loadProducts();
  loadSubs();
  restorePurchases();
  $('#panel-settings').hidden = true;
  $('#panel-member').hidden = false;
  $('#page-title').textContent = T['member.title'];
  scrollTo(0, 0);
}
$('#member-card').addEventListener('click', openMember);
$('#member-back').addEventListener('click', () => selectTab('settings'));

/** 用 Apple 登入（已經登入時是綁定 Apple）：在瀏覽器登入，完成後跳回 copyc://auth。 */
async function signInApple() {
  try {
    const url = await invoke('apple_start');
    if (bridge?.openWeb) bridge.openWeb(url);
    else window.open(url, '_blank');
  } catch (e) {
    toast(errText(e));
  }
}

/** 瀏覽器跳回 App（MainActivity 收到 copyc://auth?…）。 */
window.copycAuthReturn = async () => {
  const url = bridge?.takeAuthReturn?.();
  if (!url) return;
  await run('apple_finish', { url });
};

async function signInGoogle() {
  try {
    await invoke('sign_in');
  } catch (e) {
    if (e !== 'cancelled') toast(errText(e));
  }
  refresh();
}

/** 伺服器開通「用 Apple 登入」了沒；還沒開通就不顯示 Apple 的按鈕（開通後不用更新 App）。 */
$('#sign-in-apple').hidden = true;
invoke('apple_available')
  .then((ok) => {
    appleOk = Boolean(ok);
    $('#sign-in-apple').hidden = !appleOk;
    refresh();
  })
  .catch(() => {});

$('#sign-in-apple').addEventListener('click', () => {
  closeSignIn();
  signInApple();
});

/* 主頁只有「登入帳號」；按了從下方滑出 Google／Apple 兩種登入方式 */
const signInSheet = $('#signin-sheet');
function openSignIn() {
  signInSheet.hidden = false;
  requestAnimationFrame(() => requestAnimationFrame(() => document.body.classList.add('sheet-open')));
}
function closeSignIn() {
  if (signInSheet.hidden) return;
  document.body.classList.remove('sheet-open');
  setTimeout(() => (signInSheet.hidden = true), 380);
}
$('#sign-in-open').addEventListener('click', openSignIn);
$('#signin-scrim').addEventListener('click', closeSignIn);
$('#use-google').addEventListener('click', signInGoogle);
/* 刪除帳號：全螢幕警告。倒數 5 秒後才能按「仍要刪除」，避免誤觸 */
const delDialog = $('#delete-dialog');
const delConfirm = $('#del-confirm');
let delTimer = 0;
let deleting = false;

function openDelete() {
  const tier = status?.tier ?? 'free';
  $('#del-w2').textContent = T['del.w2'](TIER_NAME[tier] ?? 'Free', usd(status?.spentCents ?? 0));
  delDialog.hidden = false;
  $('#del-keep').focus();
  let left = 5;
  delConfirm.disabled = true;
  delConfirm.textContent = T['del.wait'](left);
  clearInterval(delTimer);
  delTimer = setInterval(() => {
    left -= 1;
    if (left > 0) {
      delConfirm.textContent = T['del.wait'](left);
      return;
    }
    clearInterval(delTimer);
    delConfirm.disabled = false;
    delConfirm.textContent = T['del.confirm'];
  }, 1000);
}

function closeDelete() {
  if (deleting) return;
  clearInterval(delTimer);
  delDialog.hidden = true;
}

$('#delete-account').textContent = T['acct.delete'];
$('#delete-account').addEventListener('click', openDelete);
$('#del-keep').addEventListener('click', closeDelete);
delConfirm.addEventListener('click', async () => {
  if (deleting || delConfirm.disabled) return;
  deleting = true;
  delConfirm.disabled = true;
  $('#del-keep').disabled = true;
  delConfirm.textContent = T['del.deleting'];
  try {
    await invoke('delete_account');
    history = [];
    recent = [];
    try {
      localStorage.removeItem(RECENT_KEY);
    } catch {}
    renderRecent();
    deleting = false;
    closeDelete();
    selectTab('settings');
  } catch (e) {
    deleting = false;
    $('#del-keep').disabled = false;
    delConfirm.disabled = false;
    delConfirm.textContent = T['del.confirm'];
    toast(errText(e));
  }
  refresh();
});
// App 是被 copyc://auth 打開的（冷啟動）
setTimeout(() => window.copycAuthReturn(), 0);

/* ---------------- 登入／登出 ---------------- */

$('#sign-in').addEventListener('click', async () => {
  try {
    await invoke('sign_in');
  } catch (e) {
    if (e !== 'cancelled') toast(errText(e));
  }
  await refresh();
  if (status?.signedIn) closeSignIn();
});

let signOutArmed = 0;
$('#sign-out').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  if (!signOutArmed) {
    btn.textContent = T['in.signOutConfirm'];
    signOutArmed = setTimeout(() => {
      signOutArmed = 0;
      btn.textContent = T['in.signOut'];
    }, 3000);
    return;
  }
  clearTimeout(signOutArmed);
  signOutArmed = 0;
  btn.textContent = T['in.signOut'];
  await invoke('sign_out');
  history = [];
  // 「最近」也是這個帳號的內容，登出時一起刪除
  recent = [];
  try {
    localStorage.removeItem(RECENT_KEY);
  } catch {}
  renderRecent();
  selectTab('recent');
  refresh();
});

/* ---------------- 傳到電腦 ---------------- */

async function send(text, auto = false) {
  try {
    const sent = await invoke('send_text', { text });
    if (sent.echo) return auto || toast(T.echo);
    if (!sent.clip) return auto || toast(T.emptyClip);
    addRecent(sent.clip);
    if (auto) return toast(T.autoSent);
    const btn = $('#send');
    btn.classList.add('sent');
    setTimeout(() => btn.classList.remove('sent'), 420);
    toast(T.sentToast);
  } catch (e) {
    toast(errText(e));
  }
}

/** 讀一次剪貼簿：優先用 Android 原生的讀法（帶格式的文字也讀得到），電腦上開發時改用外掛。 */
async function readOnce() {
  if (bridge?.readClipboard) {
    try {
      return bridge.readClipboard() || null;
    } catch {
      return null;
    }
  }
  return invoke('read_clipboard').catch(() => null);
}

/** Android 只讓前景、而且有焦點的 App 讀剪貼簿：剛打開時多試幾次。 */
async function readClipboard() {
  for (let i = 0; i < 4; i++) {
    const text = await readOnce();
    if (text) return text;
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

$('#send').addEventListener('click', async () => {
  const text = await readClipboard();
  if (!text) return toast(T.emptyClip);
  send(text);
});

// 從其他 App「分享 → CopyC」傳來的文字，或快速設定的「傳到電腦」：連上之後再做
let sharedText = null;
let sendClipboardPending = false;
function takePending() {
  const text = bridge?.takeShared?.();
  if (text) sharedText = text;
  const action = bridge?.takeAction?.();
  if (action === 'sendClipboard') sendClipboardPending = true;
  if (action === 'openFiles') selectTab('files');
  takeFiles();
}
async function runPending() {
  if (sharedText) {
    const text = sharedText;
    sharedText = null;
    send(text);
  }
  if (sendClipboardPending && document.hasFocus()) {
    sendClipboardPending = false;
    const text = await readClipboard();
    if (text) send(text);
    else toast(T.emptyClip);
  }
}
window.addEventListener('focus', () => {
  if (status && (status.live === 'on' || status.lanPeers)) runPending();
  autoSend();
});

/* ---------------- 回到 CopyC 時自動傳送剪貼簿 ---------------- */

// Android 不讓 App 在背景讀剪貼簿，所以在使用者回到 CopyC 的那一刻讀一次：
// 內容是新的（不是剛傳過、也不是剛從電腦收到的），就自動傳到電腦。
const AUTO_KEY = 'copyc-autosend';
const AUTO_LAST = 'copyc-autosend-last';
let autoOn = true;
try {
  autoOn = localStorage.getItem(AUTO_KEY) !== '0';
} catch {}
$('#pref-auto').checked = autoOn;
$('#pref-auto').addEventListener('change', (e) => {
  autoOn = e.target.checked;
  try {
    localStorage.setItem(AUTO_KEY, autoOn ? '1' : '0');
  } catch {}
  if (autoOn) autoSend();
});

/** 只存雜湊，不把剪貼簿內容留在手機上。 */
function hashText(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36) + ':' + text.length;
}

let autoBusy = false;
async function autoSend() {
  if (!autoOn || autoBusy || !status?.signedIn || document.visibilityState !== 'visible') return;
  if (sharedText || sendClipboardPending) return; // 分享或快速設定按鈕的內容會另外處理
  autoBusy = true;
  try {
    const text = await readClipboard();
    if (!text || bridge?.clipboardSensitive?.()) return;
    const h = hashText(text);
    let last = null;
    try {
      last = localStorage.getItem(AUTO_LAST);
    } catch {}
    if (h === last || recent.some((r) => r.text === text)) return;
    try {
      localStorage.setItem(AUTO_LAST, h);
    } catch {}
    await send(text, true);
  } finally {
    autoBusy = false;
  }
}

/* ---------------- 檔案：和電腦、其他手機互傳 ---------------- */

let files = null;
let pendingFiles = [];
let filesPeer = null;
try {
  filesPeer = localStorage.getItem('copyc-files-peer');
} catch {}

const LIMITS = [100, 500, 1024, 5120, 20480, 51200, 204800];
$('#pref-remote').replaceChildren(
  ...LIMITS.map((mb) => {
    const o = document.createElement('option');
    o.value = String(mb);
    o.textContent = mb === 100 ? T['set.remoteRec'] : mb < 1024 ? `${mb} MB` : `${mb / 1024} GB`;
    return o;
  }),
);
$('#pref-remote').addEventListener('change', savePrefs);

function bytes(n) {
  const units = ['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte'];
  let i = 0;
  let v = Number(n) || 0;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  return new Intl.NumberFormat(LOCALE, { style: 'unit', unit: units[i], unitDisplay: 'short', maximumFractionDigits: i && v < 100 ? 1 : 0 }).format(v);
}

/** 分享選單或「選擇檔案」準備好的檔案。 */
function takeFiles() {
  const raw = bridge?.takeSharedFiles?.();
  if (!raw) {
    if (bridge?.isPreparing?.()) {
      selectTab('files');
      $('#files-pending').hidden = false;
      $('#files-pending').textContent = T['files.preparing'];
    }
    return;
  }
  try {
    const list = JSON.parse(raw);
    if (list.length) {
      pendingFiles = list;
      selectTab('files');
    }
  } catch {}
  renderFiles();
}
window.copycFilesReady = takeFiles;

async function refreshFiles() {
  files = await invoke('files_status').catch(() => null);
  renderFiles();
}

function chosenPeer() {
  const peers = files?.peers ?? [];
  return peers.find((p) => p.id === filesPeer) ?? peers[0] ?? null;
}

function renderFiles() {
  const peers = files?.peers ?? [];
  const peer = chosenPeer();
  $('#files-peers').replaceChildren(
    ...peers.map((p) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `chip peer press${p.id === peer?.id ? ' on' : ''}`;
      // 像電腦版：裝置名稱＋小標籤（Wi-Fi／雲端）
      const name = document.createElement('span');
      name.textContent = p.name || '—';
      const tag = document.createElement('i');
      tag.textContent = p.lan ? 'Wi-Fi' : p.ble ? T['files.ble'] : T['files.cloud'];
      b.append(name, tag);
      b.addEventListener('click', () => {
        filesPeer = p.id;
        try {
          localStorage.setItem('copyc-files-peer', p.id);
        } catch {}
        renderFiles();
      });
      return b;
    }),
  );
  $('#files-nopeers').hidden = peers.length > 0;
  const pending = $('#files-pending');
  if (pendingFiles.length) {
    const total = pendingFiles.reduce((a, f) => a + (f.size || 0), 0);
    pending.hidden = false;
    pending.textContent = T['files.pending'](pendingFiles.length, bytes(total));
  } else if (!bridge?.isPreparing?.()) {
    pending.hidden = true;
  }
  // 有待傳送的檔案時，「傳送到…」才是主要按鈕
  $('#files-pick').classList.toggle('primary', !pendingFiles.length);
  $('#files-pick').classList.toggle('ghost', pendingFiles.length > 0);
  const go = $('#files-go');
  go.hidden = !pendingFiles.length || !peer;
  if (peer) go.textContent = T['files.sendTo'](peer.name || '—');

  const inbox = files?.inbox ?? [];
  $('#files-inbox-h').hidden = !inbox.length;
  $('#files-inbox').replaceChildren(...inbox.map(inboxRow));
  const items = files?.items ?? [];
  $('#files-list-h').hidden = !items.length;
  $('#files-list').replaceChildren(...items.map(itemRow));
}

const ICONS = {
  in: '<svg viewBox="0 0 24 24"><path d="M12 4.5v11M7.5 11l4.5 4.5 4.5-4.5"/><path d="M5 19.5h14"/></svg>',
  out: '<svg viewBox="0 0 24 24"><path d="M12 15.5v-11M7.5 9 12 4.5 16.5 9"/><path d="M5 19.5h14"/></svg>',
  cloud: '<svg viewBox="0 0 24 24"><path d="M7.5 18.5h9.8a3.7 3.7 0 0 0 .6-7.4 5.6 5.6 0 0 0-10.8-1.2 4.3 4.3 0 0 0 .4 8.6z"/><path d="M12 10.5v5.5M9.6 13.6 12 16l2.4-2.4"/></svg>',
};

function fileRow(name, meta, bad, button, progress, kind = 'in') {
  const li = document.createElement('li');
  li.classList.add('file');
  if (bad) li.classList.add('bad');
  const lead = document.createElement('span');
  lead.className = `lead ${kind}`;
  lead.setAttribute('aria-hidden', 'true');
  lead.innerHTML = ICONS[kind];
  li.append(lead);
  const text = document.createElement('div');
  text.className = 'text';
  text.textContent = name;
  const info = document.createElement('div');
  info.className = 'meta';
  info.textContent = meta;
  li.append(text);
  if (button) li.append(button);
  li.append(info);
  if (progress != null) {
    const bar = document.createElement('div');
    bar.className = 'bar';
    const fill = document.createElement('i');
    fill.style.setProperty('--p', progress);
    bar.append(fill);
    li.append(bar);
  }
  return li;
}

/** 列右邊的按鈕；primary（下載、打開）是綠色，其他（取消）是白底細框。 */
function actionButton(label, fn, primary = true) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = `copy${primary ? ' go' : ''} press`;
  b.textContent = label;
  b.addEventListener('click', fn);
  return b;
}

const errFile = (code) => T['files.err'][code] ?? T['files.err'].offline;

function inboxRow(e) {
  const expired = e.state === 'expired' || Date.now() >= e.expires;
  const parts = [T['files.from'](e.from || '—'), bytes(e.size)];
  let button = null;
  if (expired) parts.push(T['files.expired']);
  else if (e.state === 'downloading') parts.push(T['files.downloading']);
  else if (e.state === 'done' && e.uri) {
    parts.push(T['files.done']);
    button = actionButton(T['files.open'], () => bridge?.openUri?.(e.uri));
  } else {
    const ms = e.expires - Date.now();
    const h = Math.floor(ms / 3_600_000);
    parts.push(h >= 1 ? T['files.hoursLeft'](h) : T['files.minsLeft'](Math.max(1, Math.ceil(ms / 60_000))));
    if (e.error) parts.push(errFile(e.error === 'network' ? 'offline' : e.error));
    button = actionButton(T['files.download'], async () => {
      try {
        await invoke('files_download', { mid: e.mid });
        toast(T['files.downloaded']);
      } catch (err) {
        toast(errFile(err));
      }
      refreshFiles();
    });
  }
  return fileRow(e.name, parts.join(' · '), expired, button, null, 'cloud');
}

function itemRow(it) {
  const parts = [T[it.dir === 'out' ? 'files.toPeer' : 'files.from'](it.peer || '—')];
  if (it.via === 'drive') parts.push(T['files.viaDrive']);
  let button = null;
  let progress = null;
  if (['active', 'retrying', 'waiting'].includes(it.state)) {
    parts.push(it.state === 'active' ? `${bytes(it.done)} / ${bytes(it.size)}` : T[`files.${it.state}`]);
    progress = it.size ? Math.min(1, it.done / it.size) : 0;
    button = actionButton(T['files.cancel'], () => invoke('files_cancel', { id: it.id }), false);
  } else if (it.state === 'failed') {
    parts.push(errFile(it.error));
  } else if (it.state === 'done') {
    parts.push(bytes(it.size));
    parts.push(it.dir === 'out' && it.via === 'drive' ? T['files.uploaded'] : T['files.done']);
    if (it.uri) button = actionButton(T['files.open'], () => bridge?.openUri?.(it.uri));
  } else {
    parts.push(T['files.canceled']);
  }
  return fileRow(it.name, parts.join(' · '), it.state === 'failed', button, progress, it.dir === 'out' ? 'out' : 'in');
}

$('#files-pick').addEventListener('click', () => bridge?.pickFiles?.());
$('#files-go').addEventListener('click', async () => {
  const peer = chosenPeer();
  if (!peer || !pendingFiles.length) return;
  const paths = pendingFiles.map((f) => f.path);
  pendingFiles = [];
  const n = await invoke('files_send', { paths, peer: peer.id }).catch(() => 0);
  toast(n ? T['files.sent'](peer.name) : T['files.err'].offline);
  refreshFiles();
});

let filesTimer = 0;
listen('files', () => {
  clearTimeout(filesTimer);
  filesTimer = setTimeout(refreshFiles, 80);
});

/* ---------------- 錯誤回報 ---------------- */

const reportSheet = $('#report-sheet');
let reportId = 0;
let reportOpen = false;

async function openReport(id) {
  if (reportOpen) return;
  reportOpen = true;
  const p = await invoke('report_pending', { id }).catch(() => null);
  reportId = p?.id ?? 0;
  const manual = !reportId;
  $('#report-lead').textContent = manual
    ? T['report.manualLead']
    : T['report.errorLead'](T[`report.kind.${p.kind}`] ?? T['report.kind.other']);
  $('#report-desc').value = '';
  $('#report-email').value = p?.email ?? '';
  $('#report-skip').textContent = T[manual ? 'report.cancel' : 'report.skip'];
  $('#report-send').textContent = T[manual ? 'report.submit' : 'report.send'];
  $('#report-send').disabled = false;
  reportStatus('');
  reportSheet.hidden = false;
  requestAnimationFrame(() => requestAnimationFrame(() => document.body.classList.add('sheet-open')));
}

function reportStatus(text, error = false) {
  const s = $('#report-status');
  s.textContent = text;
  s.classList.toggle('is-error', error);
}

function closeReport() {
  reportOpen = false;
  document.body.classList.remove('sheet-open');
  setTimeout(() => (reportSheet.hidden = true), 380);
}

function skipReport() {
  if (reportId) invoke('report_dismiss', { id: reportId }).catch(() => {});
  reportId = 0;
  closeReport();
}

$('#report-open').addEventListener('click', () => openReport(0));
$('#report-skip').addEventListener('click', skipReport);
$('#report-scrim').addEventListener('click', skipReport);
$('#report-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const send = $('#report-send');
  if (send.disabled) return;
  send.disabled = true;
  reportStatus(T['report.sending']);
  const ok = await invoke('report_send', {
    id: reportId,
    description: $('#report-desc').value,
    email: $('#report-email').value,
  }).then(
    () => true,
    () => false,
  );
  if (ok) {
    reportId = 0;
    closeReport();
    toast(T['report.sent']);
  } else {
    reportStatus(T['report.failed'], true);
    send.disabled = false;
  }
});

/** App 打開或回到前景：有還沒回答的問題就詢問。 */
function askPendingReport() {
  invoke('report_next')
    .then((id) => id && openReport(id))
    .catch(() => {});
}

listen('problem', (e) => {
  if (document.visibilityState === 'visible') openReport(e.payload);
});

/* ---------------- 事件 ---------------- */

listen('status', refresh);
listen('clip', (e) => {
  addRecent(e.payload);
  toast(T.received(e.payload.device));
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') {
    invoke('pause').catch(() => {});
    return;
  }
  takePending();
  invoke('resume').catch(() => {});
  refresh().then(autoSend).then(restorePurchases);
  if (!$('#panel-member').hidden) loadSubs();
  askPendingReport();
});

renderRecent();
takePending();
invoke('resume').catch(() => {});
refresh().then(autoSend).then(restorePurchases);
setTimeout(askPendingReport, 1200);
