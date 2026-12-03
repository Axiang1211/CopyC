// 偏好設定視窗
import { buildLead, compose, fill, summary, timeAgo } from './shared/compose.js';
import { applyI18n, formatNumber, getLang, locale, setLang, setOverrides, t } from './shared/i18n.js';
import { CUSTOM_TIER, THEMES, allowed, applyTheme, resolveTheme } from './shared/themes.js';

const { invoke } = window.__TAURI__.core;
/** 伺服器開通「用 Apple 登入」了沒（見下方 apple_available）；還沒開通就不顯示 Apple 的按鈕。 */
let appleOk = false;
const { listen } = window.__TAURI__.event;

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

let settings = null;
let overview = null;

const debounce = (fn, ms) => {
  let t = 0;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
};

function restart(el, cls) {
  el.classList.remove(cls);
  void el.offsetWidth;
  el.classList.add(cls);
}

const persist = debounce(async () => {
  settings = await invoke('update_settings', { settings });
  syncAll();
  refreshOverview(); // 語言可能改了，重新取得實際使用的語言
}, 120);

function set(key, value) {
  settings[key] = value;
  syncAll();
  persist();
}

/* ---------------- 平台與品牌 ---------------- */

const platformLabel = (p) => ({ macos: 'macOS', windows: 'Windows', linux: t('platform.linux') })[p] ?? p;

function applyPlatform(platform) {
  document.body.dataset.platform = platform;
  $('#hero-platform').textContent = platformLabel(platform);
  // 商店版由 Microsoft Store / App Store 負責更新
  $('#updates-row').hidden = overview.packaged;
  // Mac App Store 版：更新全交給 App Store；不顯示外部贊助連結（App Store 規定只能用 App 內購）；
  // 沙盒裡選的資料夾重開後就沒有權限，收到的檔案固定放在「下載」
  const appStore = overview.channel === 'appstore';
  $('#check-row').hidden = appStore;
  $('#kopi-row').hidden = appStore;
  $('#tx-dir-change').hidden = appStore;
  renderAutostart();
  $('#about-version').textContent = t('about.version', overview.version, platformLabel(platform));
  // Mac：顯示這台的型號，以及有沒有偵測到靈動島 / 瀏海
  const device = $('#about-device');
  const lines = [];
  if (overview.device) lines.push(t('about.device', overview.device));
  if (overview.camera === 'island') lines.push(t('about.island'));
  else if (overview.camera === 'notch') lines.push(t('about.notch'));
  device.textContent = lines.join(' · ');
  device.hidden = !lines.length;
}

/** 套用語言：靜態文字、動態文字與所有元件重新繪製。 */
function applyLanguage(lang) {
  setLang(lang);
  tagsList.replaceChildren();
  if (suggest.classList.contains('is-open')) openSuggest();
  ticks.forEach((tick, i) => (tick.textContent = formatNumber(DURATIONS[i] / 1000, { minimumFractionDigits: 1 })));
  applyI18n();
  document.title = t('doc.title');
  applyPlatform(overview.platform);
  const section = sections.find((sec) => sec.id === activeId);
  if (section) $('#page-title').textContent = section.dataset.title;
  renderHistory();
  renderUpdate();
  syncAll();
  renderHistoryPage();
  renderCloud();
  renderTransfer();
  renderOnboarding();
}

/* ---------------- 錨點導航 + 滾動收縮頂欄 ---------------- */

const scroller = $('#content-scroll');
const navItems = $$('.nav-item');
const sections = $$('.section');
let activeId = '';

function activate(id) {
  if (id === activeId) return;
  activeId = id;
  const item = navItems.find((n) => n.dataset.target === id);
  navItems.forEach((n) => n.classList.toggle('is-active', n === item));
  if (item) $('#nav-highlight').style.setProperty('--y', `${item.offsetTop}px`);
  const title = $('#page-title');
  title.textContent = sections.find((s) => s.id === id)?.dataset.title ?? '';
  restart(title, 'is-swap');
}

// 點左側導航後的平滑捲動途中，不讓經過的段落搶走高亮（否則高光會先跳到目標、又被拉回中間段落）。
// 捲動停下約 150ms 後解除；使用者自己滾輪、觸控或按鍵時立即解除。
let navLock = false;
let navLockTimer;
function holdNav() {
  navLock = true;
  clearTimeout(navLockTimer);
  navLockTimer = setTimeout(() => (navLock = false), 150);
}
function releaseNav() {
  navLock = false;
  clearTimeout(navLockTimer);
}
for (const type of ['wheel', 'touchstart', 'keydown', 'pointerdown']) scroller.addEventListener(type, releaseNav, { passive: true });

const spy = new IntersectionObserver(
  (entries) => {
    if (navLock) return;
    const hit = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
    if (hit) activate(hit.target.id);
  },
  { root: scroller, rootMargin: '-30% 0px -60% 0px' },
);
sections.forEach((s) => spy.observe(s));

// 頂欄收縮：往下捲超過 40px 才收、回到 8px 以內才展開（中間不切換，不會在臨界點來回跳）；
// 頂欄佔的高度固定，收縮只改外觀，所以不會推動下面的內容、也不會讓捲動位置被瀏覽器校正。
const topbar = $('#topbar');
let compactFrame = 0;
function syncTopbar() {
  compactFrame = 0;
  const y = scroller.scrollTop;
  const compact = topbar.classList.contains('is-compact');
  if (!compact && y > 40) topbar.classList.add('is-compact');
  else if (compact && y < 8) topbar.classList.remove('is-compact');
}

scroller.addEventListener(
  'scroll',
  () => {
    if (!compactFrame) compactFrame = requestAnimationFrame(syncTopbar);
    if (navLock) {
      holdNav();
      return;
    }
    // 最後一段較短，捲到底時直接高亮
    if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4) activate(sections.at(-1).id);
  },
  { passive: true },
);

navItems.forEach((item) =>
  item.addEventListener('click', (e) => {
    e.preventDefault();
    // 在會員中心時按左側導航：先回到一般的頁面
    if (!$('#member-page').hidden) closeMember();
    const target = document.getElementById(item.dataset.target);
    holdNav();
    scroller.scrollTo({ top: target.offsetTop - 70, behavior: 'smooth' });
    activate(item.dataset.target);
  }),
);

/* ---------------- Split Button ---------------- */

const splitMenu = $('#split-menu');
const splitArrow = $('#split-arrow');

function setMenu(open) {
  splitMenu.classList.toggle('is-open', open);
  splitArrow.setAttribute('aria-expanded', String(open));
  if (open) splitMenu.querySelector('button')?.focus({ preventScroll: true });
}

$('#split-main').addEventListener('click', () => invoke('preview_hud', { kind: 'text' }));
splitArrow.addEventListener('click', () => setMenu(!splitMenu.classList.contains('is-open')));
splitMenu.addEventListener('click', (e) => {
  const kind = e.target.closest('[data-kind]')?.dataset.kind;
  if (!kind) return;
  setMenu(false);
  invoke('preview_hud', { kind });
});
splitMenu.addEventListener('keydown', (e) => {
  const items = $$('button', splitMenu);
  const i = items.indexOf(document.activeElement);
  if (e.key === 'ArrowDown') items[(i + 1) % items.length].focus();
  else if (e.key === 'ArrowUp') items[(i - 1 + items.length) % items.length].focus();
  else if (e.key === 'Escape') {
    setMenu(false);
    splitArrow.focus();
  } else return;
  e.preventDefault();
});

/* ---------------- 開關 ---------------- */

$$('input.switch[data-setting]').forEach((el) =>
  el.addEventListener('change', () => set(el.dataset.setting, el.checked)),
);

$('#status-toggle').addEventListener('click', () => set('paused', !settings.paused));

/* ---------------- 重新整理（左下角「守護中」上方） ---------------- */

// 重新讀取畫面上的資料；登入時也請背景馬上找附近的裝置、重讀裝置清單與收件匣、斷線就重連
$('#refresh').addEventListener('click', async () => {
  const btn = $('#refresh');
  if (btn.classList.contains('is-spinning')) return;
  btn.classList.add('is-spinning');
  const started = Date.now();
  await invoke('cloud_refresh').catch(() => {});
  await Promise.all([refreshOverview(), refreshCloud(), refreshTransfer(), refreshRemote(), refreshAutostart(), loadHistory({ keep: true })].map((p) => Promise.resolve(p).catch(() => {})));
  // 背景的檢查需要一點時間：至少轉 1.2 秒，之後再讀一次結果
  setTimeout(async () => {
    await Promise.all([refreshCloud(), refreshTransfer()].map((p) => p.catch(() => {})));
    btn.classList.remove('is-spinning');
  }, Math.max(0, 1200 - (Date.now() - started)) + 600);
});

/* ---------------- 裝置名稱（同步頁） ---------------- */

// 空白＝用系統的電腦名稱（顯示在提示文字裡）。按 Enter 或離開欄位時儲存。
const nameInput = $('#device-name');
function saveDeviceName() {
  const value = nameInput.value.trim().slice(0, 40);
  if (value !== (settings.deviceName ?? '')) set('deviceName', value);
}
nameInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') nameInput.blur();
  if (e.key === 'Escape') {
    nameInput.value = settings.deviceName ?? '';
    nameInput.blur();
  }
});
nameInput.addEventListener('blur', saveDeviceName);

/* ---------------- 開機自動啟動 ---------------- */

// 實際狀態以系統為準（使用者也可能在 Windows 設定 / 系統設定裡改），開窗與回到視窗時重新讀取
let autostart = { enabled: false, blocked: false, misplaced: false };

function renderAutostart() {
  const sw = $('#autostart');
  sw.checked = autostart.enabled;
  // Mac 從 DMG 或暫存位置執行時不能登記（重開機就找不到），先請使用者拖進「應用程式」
  sw.disabled = autostart.blocked || autostart.misplaced;
  const hint = autostart.blocked
    ? overview.platform === 'macos'
      ? 'general.autostartApprove'
      : 'general.autostartBlocked'
    : autostart.misplaced
      ? 'general.autostartMove'
      : overview.platform === 'macos'
      ? 'general.autostartMac'
      : 'general.autostartWin';
  $('#autostart-hint').textContent = t(hint);
}

async function refreshAutostart() {
  autostart = await invoke('get_autostart');
  renderAutostart();
}

$('#autostart').addEventListener('change', async (e) => {
  autostart = await invoke('set_autostart', { enabled: e.target.checked });
  renderAutostart();
});
window.addEventListener('focus', () => refreshAutostart().catch(() => {}));

/* ---------------- 總覽：預覽、托盤、按壓傾斜 ---------------- */

const sampleText = () => ({ kind: 'text', preview: t('sample.textPreview'), truncated: true, chars: 142, lines: 3 });
const VARIANT = { top: 'pill', cursor: 'bubble' };

function mockHud(payload, variant, count = 1) {
  const hud = document.createElement('div');
  hud.className = 'hud is-shown';
  hud.dataset.variant = variant;
  hud.style.setProperty('--alpha', String(settings?.opacity ?? 0.96));
  applyTheme(hud, currentTheme());
  const view = compose(payload, count);
  const main = document.createElement('div');
  main.className = 'main';
  const copy = document.createElement('div');
  copy.className = 'copy';
  const title = document.createElement('p');
  title.className = 'title';
  const titleText = document.createElement('span');
  fill(titleText, view.title);
  title.append(titleText);
  if (view.badge) {
    const badge = document.createElement('span');
    badge.className = 'badge num';
    badge.textContent = view.badge;
    title.append(badge);
  }
  const detail = document.createElement('p');
  detail.className = 'detail';
  fill(detail, view.detail);
  copy.append(title, detail);
  main.append(buildLead(view.lead), copy);
  hud.append(main);
  return hud;
}

let lastPreviewKey = '';
function renderHeroPreview() {
  const variant = VARIANT[settings.position] ?? 'card';
  const box = $('#hero-preview');
  const key = `${variant}|${settings.privacyMode}`;
  const payload = settings.privacyMode ? { kind: 'private' } : sampleText();
  const hud = mockHud(payload, variant);
  box.dataset.variant = variant;
  box.replaceChildren(hud);
  if (key !== lastPreviewKey) restart(hud, 'is-entering');
  lastPreviewKey = key;
}

const tray = $('#history-tray');
$('#tray-toggle').addEventListener('click', () => {
  const open = !tray.classList.contains('is-open');
  tray.classList.toggle('is-open', open);
  $('#tray-toggle').setAttribute('aria-expanded', String(open));
});
$('#clear-history').addEventListener('click', async () => {
  await invoke('clear_history');
  refreshOverview();
});

function renderHistory() {
  const items = overview.history;
  $('#tray-summary').textContent = items.length ? t('tray.count', items.length) : t('tray.none');
  $('#history-list').replaceChildren(
    ...items.map((item, i) => {
      const li = document.createElement('li');
      li.style.setProperty('--i', i);
      const text = document.createElement('span');
      text.className = 'text';
      fill(text, summary(item.payload));
      const meta = document.createElement('span');
      meta.className = 'meta';
      meta.textContent = [item.source, timeAgo(item.at)].filter(Boolean).join(' · ');
      li.append(buildLead(compose(item.payload).lead, 'mini'), text, meta);
      return li;
    }),
  );
}

function setStat(el, value) {
  const next = formatNumber(value);
  if (el.textContent !== next) {
    el.textContent = next;
    restart(el, 'bump');
  }
}

// 按壓傾斜卡片：朝按下的位置微微壓下，光斑聚攏到指尖
const hero = $('#hero');
const glow = $('#hero-glow');
let pressed = false;
function tilt(e) {
  const r = hero.getBoundingClientRect();
  const x = e.clientX - r.left;
  const y = e.clientY - r.top;
  const ry = (x / r.width - 0.5) * 6;
  const rx = (0.5 - y / r.height) * 6;
  hero.style.transition = 'transform 120ms ease-out';
  hero.style.transform = `perspective(900px) rotateX(${rx.toFixed(2)}deg) rotateY(${ry.toFixed(2)}deg) scale(0.985)`;
  glow.style.background = `radial-gradient(220px circle at ${x}px ${y}px, rgba(16, 185, 129, 0.34), transparent 70%)`;
}
function release() {
  if (!pressed) return;
  pressed = false;
  hero.style.transition = '';
  hero.style.transform = '';
  glow.style.background = '';
}
hero.addEventListener('pointerdown', (e) => {
  pressed = true;
  tilt(e);
});
hero.addEventListener('pointermove', (e) => pressed && tilt(e));
hero.addEventListener('pointerup', release);
hero.addEventListener('pointerleave', release);

/* ---------------- 顯示位置 ---------------- */

const spots = $$('.spot');
spots.forEach((spot) => spot.addEventListener('click', () => set('position', spot.dataset.position)));
$('#screen').addEventListener('keydown', (e) => {
  const i = spots.findIndex((s) => s.dataset.position === settings.position);
  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
  if (!step) return;
  e.preventDefault();
  const next = spots[(i + step + spots.length) % spots.length];
  set('position', next.dataset.position);
  next.focus();
});

/* ---------------- Size Dial：停留秒數 ---------------- */

const DIAL_STEP = 48;
const DURATIONS = Array.from({ length: 23 }, (_, i) => 800 + i * 100);
const dial = $('#dial');
const dialTrack = $('#dial-track');
let dialIndex = -1;
let dialOffset = 0;

dialTrack.replaceChildren(
  ...DURATIONS.map((ms, i) => {
    const t = document.createElement('span');
    t.className = `tick${ms % 500 === 0 ? ' is-major' : ''}`;
    t.textContent = (ms / 1000).toFixed(1);
    t.dataset.index = i;
    return t;
  }),
);
const ticks = $$('.tick', dialTrack);

function paintDial(index, offset, snapping) {
  dialTrack.classList.toggle('is-snapping', snapping);
  dialTrack.style.setProperty('--offset', `${offset}px`);
  ticks.forEach((t, i) => t.classList.toggle('is-current', i === index));
  const seconds = (DURATIONS[index] / 1000).toFixed(1);
  const localizedSeconds = formatNumber(DURATIONS[index] / 1000, { minimumFractionDigits: 1 });
  $('#duration-label').textContent = localizedSeconds;
  dial.setAttribute('aria-valuenow', seconds);
  dial.setAttribute('aria-valuetext', t('dial.valuetext', localizedSeconds));
}
function dialTo(index, commit = true) {
  dialIndex = Math.max(0, Math.min(DURATIONS.length - 1, index));
  dialOffset = -dialIndex * DIAL_STEP;
  paintDial(dialIndex, dialOffset, true);
  if (commit && DURATIONS[dialIndex] !== settings.durationMs) set('durationMs', DURATIONS[dialIndex]);
}

let drag = null;
dial.addEventListener('pointerdown', (e) => {
  drag = { x: e.clientX, start: dialOffset, moved: false };
  dial.setPointerCapture(e.pointerId);
});
dial.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.x;
  if (Math.abs(dx) > 3) drag.moved = true;
  const min = -(DURATIONS.length - 1) * DIAL_STEP;
  // 超出兩端時給一點橡皮筋阻力
  let offset = drag.start + dx;
  if (offset > 0) offset *= 0.35;
  if (offset < min) offset = min + (offset - min) * 0.35;
  dialOffset = offset;
  paintDial(Math.round(-Math.max(min, Math.min(0, offset)) / DIAL_STEP), offset, false);
});
dial.addEventListener('pointerup', (e) => {
  if (!drag) return;
  const tick = e.target.closest('.tick');
  const index = !drag.moved && tick ? Number(tick.dataset.index) : Math.round(-dialOffset / DIAL_STEP);
  drag = null;
  dialTo(index);
});
dial.addEventListener('pointercancel', () => {
  drag = null;
  dialTo(dialIndex, false);
});
let wheelAcc = 0;
const wheelCommit = debounce(() => dialTo(dialIndex), 220);
dial.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    wheelAcc += Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    while (Math.abs(wheelAcc) >= 40) {
      const dir = Math.sign(wheelAcc);
      wheelAcc -= dir * 40;
      dialIndex = Math.max(0, Math.min(DURATIONS.length - 1, dialIndex + dir));
      dialOffset = -dialIndex * DIAL_STEP;
      paintDial(dialIndex, dialOffset, true);
    }
    wheelCommit();
  },
  { passive: false },
);
dial.addEventListener('keydown', (e) => {
  const map = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 };
  if (e.key in map) dialTo(dialIndex + map[e.key]);
  else if (e.key === 'Home') dialTo(0);
  else if (e.key === 'End') dialTo(DURATIONS.length - 1);
  else return;
  e.preventDefault();
});

/* ---------------- 不透明度 ---------------- */

const opacity = $('#opacity');
function paintOpacity(v) {
  opacity.style.setProperty('--p', `${((v - 60) / 40) * 100}%`);
  $('#opacity-value').textContent = formatNumber(v / 100, { style: 'percent' });
}
opacity.addEventListener('input', () => {
  const v = Number(opacity.value);
  paintOpacity(v);
  $$('#hero-preview .hud').forEach((h) => h.style.setProperty('--alpha', String(v / 100)));
});
opacity.addEventListener('change', () => set('opacity', Number(opacity.value) / 100));

/* ---------------- 智慧內容：篩選標籤 + 範例 ---------------- */

const chips = $$('.chip');
chips.forEach((chip) =>
  chip.addEventListener('click', () => {
    const type = chip.dataset.type;
    settings.smartTypes = { ...settings.smartTypes, [type]: !settings.smartTypes[type] };
    set('smartTypes', settings.smartTypes);
    restart($('#chip-count'), 'bump');
  }),
);

function sampleThumb() {
  const c = document.createElement('canvas');
  c.width = 96;
  c.height = 64;
  const g = c.getContext('2d');
  const grad = g.createLinearGradient(0, 0, 96, 64);
  grad.addColorStop(0, '#5C9CE6');
  grad.addColorStop(1, '#8B80F9');
  g.fillStyle = grad;
  g.fillRect(0, 0, 96, 64);
  g.fillStyle = 'rgba(255,255,255,.85)';
  g.fillRect(12, 14, 46, 6);
  g.fillRect(12, 26, 30, 6);
  return c.toDataURL('image/png');
}

const THUMB = sampleThumb();
const samples = () => [
  { type: 'text', kind: 'text', name: t('sample.text'), rule: t('sample.textRule'), payload: sampleText() },
  {
    type: 'image',
    kind: 'image',
    name: t('sample.image'),
    rule: t('sample.imageRule'),
    payload: { kind: 'image', width: 1920, height: 1080, format: 'PNG', thumb: THUMB },
  },
  {
    type: 'files',
    kind: 'files',
    name: t('sample.files'),
    rule: t('sample.filesRule'),
    payload: { kind: 'files', first: t('sample.filesName'), count: 4, isDir: false, ext: 'docx', icon: null },
  },
  { type: 'color', kind: 'color', name: t('sample.color'), rule: t('sample.colorRule'), payload: { kind: 'color', value: '#10B981' } },
  {
    type: 'url',
    kind: 'url',
    name: t('sample.url'),
    rule: t('sample.urlRule'),
    payload: { kind: 'url', scheme: 'https://', domain: 'example.com', rest: '/products/…' },
  },
  {
    type: null,
    kind: 'sensitive',
    name: t('sample.secret'),
    rule: t('sample.secretRule'),
    payload: { kind: 'sensitive', reason: 'entropy' },
  },
];

function renderGallery() {
  $('#gallery').replaceChildren(
    ...samples().map((s) => {
      const off = s.type && !settings.smartTypes[s.type];
      const payload = off ? { kind: 'generic', label: s.type } : s.payload;
      const card = document.createElement('button');
      card.type = 'button';
      card.className = `sample${off ? ' is-off' : ''}`;
      card.setAttribute('aria-label', t('sample.aria', s.name));
      const screen = document.createElement('span');
      screen.className = 'sample-screen';
      screen.append(mockHud(payload, 'card'));
      const caption = document.createElement('span');
      caption.className = 'sample-caption';
      const name = document.createElement('strong');
      name.textContent = s.name;
      const rule = document.createElement('span');
      rule.textContent = off ? t('sample.off') : s.rule;
      caption.append(name, rule);
      card.append(screen, caption);
      card.addEventListener('click', () => invoke('preview_hud', { kind: s.kind }));
      return card;
    }),
  );
}

/* ---------------- 黑名單：可刪除標籤 + 聯想浮層 ---------------- */

const KNOWN_APPS = [
  '1Password',
  'Bitwarden',
  'KeePass',
  'KeePassXC',
  'LastPass',
  'Dashlane',
  'Keychain Access',
  'Enpass',
  'NordPass',
  'Proton Pass',
  'RoboForm',
  'Keeper',
];
const AVATAR_COLORS = ['#10B981', '#E5A93C', '#E05A47', '#5C9CE6', '#8B80F9'];
const avatarColor = (name) => AVATAR_COLORS[[...name].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % AVATAR_COLORS.length];

const tagsBox = $('#tags');
const tagsList = $('#tags-list');
const tagsInput = $('#tags-input');
const suggest = $('#suggest');
let suggestions = [];
let suggestIndex = 0;

function avatar(name) {
  const a = document.createElement('span');
  a.className = 'tag-avatar';
  a.style.background = avatarColor(name);
  a.textContent = [...name.trim()][0]?.toUpperCase() ?? '?';
  return a;
}

function tagEl(name, isNew) {
  const tag = document.createElement('span');
  tag.className = `tag${isNew ? ' is-new' : ''}`;
  tag.dataset.name = name;
  const label = document.createElement('span');
  label.className = 'tag-name';
  label.textContent = name;
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'tag-remove';
  remove.setAttribute('aria-label', t('tag.remove', name));
  remove.innerHTML = '<svg viewBox="0 0 24 24"><path d="M7 7l10 10M17 7L7 17"/></svg>';
  remove.addEventListener('click', () => removeTag(name));
  tag.append(avatar(name), label, remove);
  return tag;
}

function renderTags(added) {
  const current = $$('.tag', tagsList).map((t) => t.dataset.name);
  if (!added && current.join('\n') === settings.blacklist.join('\n')) return;
  tagsList.replaceChildren(...settings.blacklist.map((n) => tagEl(n, n === added)));
}

// 刪除時先縮成小圓點，其餘標籤平滑補位（FLIP），輸入框高度跟著收縮
function removeTag(name) {
  const el = $$('.tag', tagsList).find((t) => t.dataset.name === name);
  if (!el) return;
  el.classList.add('is-removing');
  setTimeout(() => {
    const others = $$('.tag', tagsList).filter((t) => t !== el);
    const before = new Map(others.map((t) => [t, t.getBoundingClientRect()]));
    const h0 = tagsBox.offsetHeight;
    el.remove();
    const h1 = tagsBox.offsetHeight;
    others.forEach((t) => {
      const a = before.get(t);
      const b = t.getBoundingClientRect();
      const dx = a.left - b.left;
      const dy = a.top - b.top;
      if (!dx && !dy) return;
      t.style.transition = 'none';
      t.style.transform = `translate(${dx}px, ${dy}px)`;
      void t.offsetWidth;
      t.style.transition = '';
      t.style.transform = '';
    });
    if (h0 !== h1) {
      tagsBox.style.height = `${h0}px`;
      void tagsBox.offsetHeight;
      tagsBox.style.height = `${h1}px`;
      setTimeout(() => (tagsBox.style.height = ''), 280);
    }
    set(
      'blacklist',
      settings.blacklist.filter((n) => n !== name),
    );
  }, 200);
}

function addTag(name) {
  const clean = name.trim();
  if (!clean) return;
  tagsInput.value = '';
  closeSuggest();
  if (settings.blacklist.some((n) => n.toLowerCase() === clean.toLowerCase())) return;
  settings.blacklist = [...settings.blacklist, clean];
  renderTags(clean);
  set('blacklist', settings.blacklist);
}

function highlight(name, query) {
  const frag = document.createDocumentFragment();
  const i = query ? name.toLowerCase().indexOf(query.toLowerCase()) : -1;
  if (i < 0) {
    frag.append(name);
    return frag;
  }
  const mark = document.createElement('mark');
  mark.textContent = name.slice(i, i + query.length);
  frag.append(name.slice(0, i), mark, name.slice(i + query.length));
  return frag;
}

function openSuggest() {
  const query = tagsInput.value.trim();
  const recent = overview?.recentApps ?? [];
  const taken = new Set(settings.blacklist.map((n) => n.toLowerCase()));
  const seen = new Set();
  suggestions = [...recent.map((n) => [n, t('suggest.recent')]), ...KNOWN_APPS.map((n) => [n, t('suggest.pm')])]
    .filter(([n]) => {
      const k = n.toLowerCase();
      if (taken.has(k) || seen.has(k)) return false;
      seen.add(k);
      return !query || k.includes(query.toLowerCase());
    })
    .slice(0, 6);
  suggestIndex = 0;

  if (!suggestions.length && !query) return closeSuggest();
  suggest.replaceChildren(
    ...(suggestions.length
      ? suggestions.map(([name, hint], i) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = `suggest-item${i === 0 ? ' is-active' : ''}`;
          b.setAttribute('role', 'option');
          const label = document.createElement('span');
          label.append(highlight(name, query));
          const h = document.createElement('span');
          h.className = 'hint';
          h.textContent = hint;
          b.append(avatar(name), label, h);
          b.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            addTag(name);
          });
          return b;
        })
      : [Object.assign(document.createElement('p'), { className: 'suggest-empty', textContent: t('suggest.add', query) })]),
  );
  // 浮層原地長在輸入游標旁
  suggest.style.left = `${Math.min(tagsInput.offsetLeft, tagsBox.clientWidth - 290)}px`;
  suggest.style.top = `${tagsInput.offsetTop + tagsInput.offsetHeight + 6}px`;
  suggest.classList.add('is-open');
}

function closeSuggest() {
  suggest.classList.remove('is-open');
  suggestions = [];
}

function moveSuggest(dir) {
  if (!suggestions.length) return;
  suggestIndex = (suggestIndex + dir + suggestions.length) % suggestions.length;
  $$('.suggest-item', suggest).forEach((b, i) => b.classList.toggle('is-active', i === suggestIndex));
}

tagsBox.addEventListener('click', (e) => {
  if (e.target === tagsBox) tagsInput.focus();
});
tagsInput.addEventListener('focus', openSuggest);
tagsInput.addEventListener('input', openSuggest);
tagsInput.addEventListener('blur', () => setTimeout(closeSuggest, 120));
tagsInput.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') moveSuggest(1);
  else if (e.key === 'ArrowUp') moveSuggest(-1);
  else if (e.key === 'Enter') addTag(suggestions[suggestIndex]?.[0] ?? tagsInput.value);
  else if (e.key === 'Escape') closeSuggest();
  else if (e.key === 'Backspace' && !tagsInput.value && settings.blacklist.length) removeTag(settings.blacklist.at(-1));
  else return;
  e.preventDefault();
});

/* ---------------- Select 單選下拉 ---------------- */

const CHEVRON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10l5 5 5-5"/></svg>';
const CHECK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5.5 12.5l4.2 4.2L18.5 7.8"/></svg>';
const selects = [];

function makeSelect(root) {
  const key = root.dataset.setting;
  const options = JSON.parse(root.dataset.options);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'select-btn';
  btn.setAttribute('aria-haspopup', 'listbox');
  btn.setAttribute('aria-expanded', 'false');
  const label = document.createElement('span');
  btn.append(label);
  btn.insertAdjacentHTML('beforeend', CHEVRON);
  const panel = document.createElement('div');
  panel.className = 'select-panel';
  panel.setAttribute('role', 'listbox');
  const optionEls = options.map(([value, text]) => {
    const o = document.createElement('button');
    o.type = 'button';
    o.className = 'select-option';
    o.setAttribute('role', 'option');
    o.dataset.value = value;
    const txt = document.createElement('span');
    txt.className = 'select-text';
    o.append(txt);
    o.insertAdjacentHTML('beforeend', CHECK);
    o.addEventListener('click', () => {
      toggle(false);
      btn.focus();
      if (settings[key] !== value) set(key, value);
    });
    return o;
  });
  panel.append(...optionEls);
  root.append(btn, panel);

  let active = 0;
  function toggle(open) {
    root.classList.toggle('is-open', open);
    btn.setAttribute('aria-expanded', String(open));
    if (open) {
      active = Math.max(0, options.findIndex(([v]) => v === settings[key]));
      paintActive();
      // 下方空間不足時改為向上展開
      const below = window.innerHeight - btn.getBoundingClientRect().bottom;
      root.classList.toggle('is-up', below < panel.offsetHeight + 16);
    }
  }
  function paintActive() {
    optionEls.forEach((o, i) => o.classList.toggle('is-active', i === active));
  }
  btn.addEventListener('click', () => toggle(!root.classList.contains('is-open')));
  root.addEventListener('keydown', (e) => {
    const open = root.classList.contains('is-open');
    if (e.key === 'Escape' && open) toggle(false);
    else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !open) toggle(true);
    else if (e.key === 'ArrowDown') {
      active = (active + 1) % options.length;
      paintActive();
    } else if (e.key === 'ArrowUp') {
      active = (active - 1 + options.length) % options.length;
      paintActive();
    } else if (e.key === 'Enter' && open) optionEls[active].click();
    else return;
    e.preventDefault();
  });

  const sync = () => {
    const current = options.find(([v]) => v === settings[key]) ?? options[0];
    label.textContent = t(current[1]);
    optionEls.forEach((o, i) => ($('.select-text', o).textContent = t(options[i][1])));
    optionEls.forEach((o) => {
      const on = o.dataset.value === current[0];
      o.classList.toggle('is-selected', on);
      o.setAttribute('aria-selected', String(on));
    });
  };
  selects.push({ root, sync, close: () => toggle(false) });
}
$$('.select[data-setting]').forEach(makeSelect);

document.addEventListener('pointerdown', (e) => {
  if (!e.target.closest('#split')) setMenu(false);
  selects.forEach((s) => !s.root.contains(e.target) && s.close());
});

/* ---------------- 重設 ---------------- */

const resetBtn = $('#reset');
let resetArmed = 0;
resetBtn.addEventListener('click', async () => {
  if (!resetArmed) {
    resetBtn.textContent = t('reset.confirm');
    resetArmed = setTimeout(() => {
      resetArmed = 0;
      resetBtn.textContent = t('reset.btn');
    }, 2600);
    return;
  }
  clearTimeout(resetArmed);
  resetArmed = 0;
  resetBtn.textContent = t('reset.done');
  settings = await invoke('update_settings', { settings: {} });
  syncAll();
  setTimeout(() => (resetBtn.textContent = t('reset.btn')), 1400);
});

/* ---------------- 同步 ---------------- */

function syncAll() {
  if (!settings) return;
  renderThemes();
  $$('input.switch[data-setting]').forEach((el) => (el.checked = Boolean(settings[el.dataset.setting])));

  const status = $('#status-toggle');
  status.classList.toggle('is-paused', settings.paused);
  status.setAttribute('aria-checked', String(!settings.paused));
  $('#status-text').textContent = t(settings.paused ? 'status.paused' : 'status.on');
  $('#status-hint').textContent = t(settings.paused ? 'status.hintResume' : 'status.hintPause');
  $('#hero').classList.toggle('is-paused', settings.paused);
  $('#live-text').textContent = t(settings.paused ? 'hero.livePaused' : 'hero.live');

  spots.forEach((s) => {
    const on = s.dataset.position === settings.position;
    s.setAttribute('aria-checked', String(on));
    s.tabIndex = on ? 0 : -1;
  });
  $('#position-caption').textContent = t(`cap.${settings.position}`);

  if (!drag) {
    const i = DURATIONS.indexOf(Math.round(settings.durationMs / 100) * 100);
    if (i >= 0 && i !== dialIndex) dialTo(i, false);
    else paintDial(dialIndex, dialOffset, true);
  }

  const op = Math.round(settings.opacity * 100);
  if (document.activeElement !== opacity) {
    opacity.value = op;
    paintOpacity(op);
  }

  chips.forEach((c) => c.setAttribute('aria-pressed', String(Boolean(settings.smartTypes[c.dataset.type]))));
  const on = Object.values(settings.smartTypes).filter(Boolean).length;
  $('#chip-count').textContent = t('content.count', on, chips.length);

  renderTags();
  renderCloud();
  renderOnboarding();
  selects.forEach((s) => s.sync());
  renderHeroPreview();
  renderGallery();
}

/* ---------------- 新版本提示 ---------------- */

let updateDismissed = '';

function renderUpdate() {
  const version = overview.update;
  const card = $('#update-card');
  card.hidden = !version || version === updateDismissed;
  if (card.hidden) return;
  $('#update-title').textContent = t('update.title', version);
  // 官網版在背景下載好新版後，直接重新啟動就能更新；否則（或下載失敗）引導到官網下載。
  // Microsoft Store 版交給商店安裝（商店不會替換常駐在系統匣、一直在執行的 App，所以要由 App 自己請商店更新）。
  const go = $('#update-go');
  if (overview.packaged) {
    $('#update-desc').textContent = t('update.storeDesc', overview.version);
    go.textContent = t('update.storeGo');
  } else {
    $('#update-desc').textContent = overview.updateReady ? t('update.ready') : t('update.desc', overview.version);
    go.textContent = t(overview.updateReady ? 'update.restart' : 'update.go');
  }
  go.disabled = false;
}

$('#update-go').addEventListener('click', async (e) => {
  if (overview.packaged) {
    e.currentTarget.disabled = true;
    e.currentTarget.textContent = t('update.installing');
    await invoke('update_store').catch(() => {});
    return renderUpdate();
  }
  if (!overview.updateReady) return invoke('open_download');
  e.currentTarget.disabled = true;
  e.currentTarget.textContent = t('update.installing');
  if (!(await invoke('update_install').catch(() => false))) invoke('open_download');
});
// 「一般 → 檢查更新」：官網版查 GitHub、商店版問 Microsoft Store；有新版就顯示上方的提示卡並捲過去
$('#check-now').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  const status = $('#check-status');
  btn.disabled = true;
  status.textContent = t('update.checking');
  const r = await invoke('update_check').catch(() => ({ state: 'failed' }));
  btn.disabled = false;
  if (r?.state === 'found') {
    status.textContent = t('update.found', r.version);
    updateDismissed = '';
    overview.update = r.version;
    renderUpdate();
    $('#content-scroll').scrollTo({ top: 0, behavior: 'smooth' }); // 提示卡在頁面最上方
  } else {
    status.textContent = r?.state === 'latest' ? t('update.latest', overview.version) : t('update.checkFailed');
  }
});
$('#kopi').addEventListener('click', () => invoke('open_kopi'));
$('#update-later').addEventListener('click', () => {
  updateDismissed = overview.update;
  renderUpdate();
});

/* ---------------- 歷史紀錄（本機資料庫） ---------------- */

const HISTORY_PAGE = 50;
const HISTORY_CATS = ['text', 'link', 'email', 'phone', 'code', 'color', 'image', 'files', 'secret'];
const COPY_ICON =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8.5" y="8.5" width="11" height="11" rx="2.5"/><path d="M5 15.5V6.8A1.8 1.8 0 0 1 6.8 5h8.7"/></svg>';
const DELETE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7.5 7.5l9 9M16.5 7.5l-9 9"/></svg>';
const hist = { q: '', category: null, items: [], total: 0, counts: {}, token: 0 };

/** 一天內用「剛剛 / N 分鐘前 / 時:分」，更早的加上日期。 */
function historyTime(ms) {
  const d = new Date(ms);
  if (Date.now() - ms < 86_400_000 && d.getDate() === new Date().getDate()) return timeAgo(ms);
  return new Intl.DateTimeFormat(locale(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(d);
}

/** 重新查詢；keep 為 true 時保留目前已載入的筆數（資料變動時刷新用）。 */
async function loadHistory({ append = false, keep = false } = {}) {
  const token = ++hist.token;
  const offset = append ? hist.items.length : 0;
  const limit = keep ? Math.max(HISTORY_PAGE, hist.items.length) : HISTORY_PAGE;
  const page = await invoke('history_query', { q: hist.q, category: hist.category, offset, limit }).catch(() => null);
  if (!page || token !== hist.token) return;
  hist.items = append ? hist.items.concat(page.items) : page.items;
  hist.total = page.total;
  hist.counts = page.counts;
  renderHistoryPage();
}
const refreshHistory = debounce(() => loadHistory({ keep: true }), 250);

function renderHistoryChips() {
  const total = Object.values(hist.counts).reduce((a, b) => a + b, 0);
  const cats = [null, ...HISTORY_CATS.filter((c) => hist.counts[c] || hist.category === c)];
  $('#hist-chips').replaceChildren(
    ...cats.map((cat) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip';
      chip.setAttribute('aria-pressed', String(hist.category === cat));
      const label = document.createElement('span');
      label.textContent = t(cat ? `history.cat.${cat}` : 'history.all');
      const count = document.createElement('span');
      count.className = 'chip-count num';
      count.textContent = formatNumber(cat ? hist.counts[cat] ?? 0 : total);
      chip.append(label, count);
      chip.addEventListener('click', () => {
        hist.category = cat;
        loadHistory();
      });
      return chip;
    }),
  );
}

/** 列表文字：文字類顯示全文開頭，檔案顯示路徑，其他用與通知框相同的摘要。 */
function historyText(item, el) {
  if (item.text) {
    el.textContent = item.text;
  } else if (item.paths.length) {
    const more = item.payload?.count > item.paths.length ? `\n${t('sum.filesMore', item.payload.count)}` : '';
    el.textContent = item.paths.join('\n') + more;
  } else {
    fill(el, summary(item.payload));
  }
}

function renderHistoryPage() {
  renderHistoryChips();
  const note = $('#hist-note');
  note.hidden = !(settings?.privacyMode || settings?.historyEnabled === false);
  note.textContent = settings?.privacyMode ? t('history.privacyNote') : t('history.offNote');

  $('#hist-list').replaceChildren(
    ...hist.items.map((item) => {
      const li = document.createElement('li');
      li.className = 'history-item';
      const body = document.createElement('div');
      body.className = 'history-body';
      const text = document.createElement('p');
      text.className = 'history-text';
      historyText(item, text);
      const meta = document.createElement('p');
      meta.className = 'history-meta';
      const from = item.origin ? t('history.from', item.origin) : item.source;
      meta.textContent = [t(`history.cat.${item.category}`), from, historyTime(item.at)].filter(Boolean).join(' · ');
      body.append(text, meta);

      const actions = document.createElement('div');
      actions.className = 'history-actions';
      if (item.canCopy) {
        const copy = document.createElement('button');
        copy.type = 'button';
        copy.className = 'icon-btn';
        copy.innerHTML = COPY_ICON;
        copy.title = t('history.copy');
        copy.setAttribute('aria-label', copy.title);
        copy.addEventListener('click', async () => {
          const result = await invoke('history_copy', { id: item.id }).catch(() => 'error');
          if (result === 'ok') {
            li.classList.remove('is-copied');
            void li.offsetWidth;
            li.classList.add('is-copied');
            copy.title = t('history.copied');
          } else {
            showHistoryNote(t(result === 'missing' ? 'history.missing' : 'history.unavailable'));
          }
        });
        actions.append(copy);
      }
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'icon-btn';
      del.innerHTML = DELETE_ICON;
      del.title = t('history.delete');
      del.setAttribute('aria-label', del.title);
      del.addEventListener('click', () => {
        li.classList.add('is-removing');
        invoke('history_delete', { id: item.id }).catch(() => {});
      });
      actions.append(del);

      li.append(buildLead(compose(item.payload).lead, 'mini'), body, actions);
      return li;
    }),
  );

  const empty = $('#hist-empty');
  empty.hidden = hist.items.length > 0;
  empty.textContent = t(hist.q || hist.category ? 'history.noMatch' : 'history.empty');
  $('#hist-more').hidden = hist.items.length >= hist.total;
}

let noteTimer = 0;
function showHistoryNote(text) {
  const note = $('#hist-note');
  note.textContent = text;
  note.hidden = false;
  clearTimeout(noteTimer);
  noteTimer = setTimeout(renderHistoryPage, 4000);
}

$('#hist-search').addEventListener(
  'input',
  debounce((e) => {
    hist.q = e.target.value;
    loadHistory();
  }, 200),
);
$('#hist-more').addEventListener('click', () => loadHistory({ append: true }));

// 清除全部：按兩次才執行，避免誤觸
let clearArmed = 0;
$('#hist-clear').addEventListener('click', (e) => {
  const btn = e.currentTarget;
  if (!clearArmed) {
    btn.textContent = t('history.clearConfirm');
    btn.classList.add('is-armed');
    clearArmed = setTimeout(() => {
      clearArmed = 0;
      btn.textContent = t('history.clearBtn');
      btn.classList.remove('is-armed');
    }, 3000);
    return;
  }
  clearTimeout(clearArmed);
  clearArmed = 0;
  btn.textContent = t('history.clearBtn');
  btn.classList.remove('is-armed');
  invoke('history_clear').catch(() => {});
});

/* ---------------- 跨裝置同步 ---------------- */

let cloud = null;

async function refreshCloud() {
  cloud = await invoke('cloud_status').catch(() => null);
  renderCloud();
  renderOnboarding();
}

/** 需要按兩次才執行的按鈕（登出、刪除雲端資料）。 */
function confirmClick(btn, idleKey, action, confirmKey = 'sync.signOutConfirm') {
  let armed = 0;
  const reset = () => {
    clearTimeout(armed);
    armed = 0;
    btn.textContent = t(idleKey);
    btn.classList.remove('is-armed');
  };
  btn.addEventListener('click', () => {
    if (!armed) {
      btn.textContent = t(confirmKey);
      btn.classList.add('is-armed');
      armed = setTimeout(reset, 3000);
      return;
    }
    reset();
    action();
  });
}

function renderCloud() {
  if (!cloud || !settings) return;
  const signedIn = cloud.signedIn;
  $('#sync-out').hidden = signedIn;
  $('#sync-in').hidden = !signedIn;
  $('#sync-options').classList.toggle('is-off', !signedIn);
  $('#sync-delete-row').hidden = !signedIn;
  $$('#sync-options input.switch').forEach((el) => (el.disabled = !signedIn));
  // 區域網路直傳是即時同步的一部分
  $('#sync-options [data-setting="cloudLan"]').disabled = !signedIn || !settings.cloudLive;
  for (const id of ['#sync-signin', '#ob-signin']) {
    const btn = $(id);
    btn.disabled = !cloud.available || cloud.busy;
    btn.querySelector('span').textContent = t(cloud.busy ? 'sync.signingIn' : 'sync.signIn');
  }
  $('#sync-apple').disabled = cloud.busy;
  $('#sync-apple').hidden = !appleOk;
  renderMember();
  renderThemes();
  $('#ob-apple').disabled = cloud.busy;
  renderAccount();

  if (signedIn) {
    $('#sync-email').textContent = cloud.email ?? '';
    $('#sync-avatar').textContent = [...(cloud.email ?? '?')][0];
    const parts = [t('sync.device', cloud.deviceName)];
    if (document.activeElement !== nameInput) nameInput.value = settings.deviceName ?? '';
    nameInput.placeholder = settings.deviceName ? '' : cloud.deviceName;
    if (settings.cloudLive) parts.push(t(cloud.live === 'on' ? 'sync.liveOn' : 'sync.liveConnecting'));
    if (settings.cloudLive && settings.cloudLan && cloud.lanPeers) parts.push(t('sync.lanPeers', cloud.lanPeers));
    if (settings.cloudBle && cloud.blePeers) parts.push(t('sync.blePeers', cloud.blePeers));
    else if (settings.cloudBle && cloud.bleState === 'connecting') parts.push(t('sync.bleConnecting'));
    else if (settings.cloudBle && cloud.bleState === 'scanning' && cloud.bleError) parts.push(t('sync.bleError', cloud.bleError));
    else if (settings.cloudBle && cloud.bleState === 'scanning') parts.push(t('sync.bleScanning'));
    else if (settings.cloudBle && cloud.bleState === 'noAdapter') parts.push(t('sync.bleNoAdapter'));
    if (cloud.syncing) parts.push(t('sync.syncing'));
    else if (settings.cloudBackup && cloud.lastSync) parts.push(t('sync.lastSync', timeAgo(cloud.lastSync)));
    const dot = document.createElement('span');
    dot.className = `sync-state-dot${cloud.live === 'on' ? ' is-on' : ''}`;
    $('#sync-state').replaceChildren(dot, parts.join(' · '));
  }

  const note = $('#sync-note');
  const failed = cloud.error ?? actionError;
  const error = failed && failed !== 'cancelled' ? t(`sync.err.${failed}`) : '';
  const text = cloud.available ? error : t('sync.unavailable');
  note.textContent = text;
  note.hidden = !text;
}

/* ---------- CopyC 帳號：Google／Apple、加密金鑰、其他裝置的請求 ---------- */

// 指令（解除綁定、刪除帳號、核准…）失敗時的錯誤，顯示在同步頁的提示裡，幾秒後清掉
let actionError = null;
function showActionError(e) {
  actionError = typeof e === 'string' ? e : 'network';
  renderCloud();
  clearTimeout(showActionError.timer);
  showActionError.timer = setTimeout(() => {
    actionError = null;
    renderCloud();
  }, 6000);
}

const PROVIDER_NAME = { google: 'Google', apple: 'Apple' };

function renderAccount() {
  const signedIn = Boolean(cloud?.signedIn);
  const hasAccount = signedIn && cloud.account;
  $('#sync-account').hidden = !hasAccount;
  if (hasAccount) {
    const ids = cloud.identities ?? [];
    $('#sync-ids').replaceChildren(
      ...['google', 'apple']
        // Apple 登入還沒開通時，不顯示「綁定 Apple」
        .filter((provider) => provider !== 'apple' || appleOk || ids.some((i) => i.provider === 'apple'))
        .map((provider) => {
        const id = ids.find((i) => i.provider === provider);
        if (!id) {
          const link = document.createElement('button');
          link.type = 'button';
          link.className = 'btn btn-small';
          link.textContent = t(provider === 'google' ? 'sync.linkGoogle' : 'sync.linkApple');
          link.disabled = cloud.busy;
          link.addEventListener('click', provider === 'google' ? signIn : signInApple);
          return link;
        }
        const chip = document.createElement('span');
        chip.className = 'sync-id';
        const name = document.createElement('b');
        name.textContent = PROVIDER_NAME[provider];
        chip.append(name);
        if (id.email) {
          const email = document.createElement('span');
          email.textContent = id.email;
          chip.append(email);
        }
        if (ids.length > 1) {
          const unlink = document.createElement('button');
          unlink.type = 'button';
          unlink.className = 'btn btn-small';
          unlink.textContent = t('sync.unlink');
          confirmClick(unlink, 'sync.unlink', () => invoke('cloud_unlink', { provider }).catch(showActionError).finally(refreshCloud));
          chip.append(unlink);
        }
        return chip;
      }),
    );
  }
  // 這台沒有登入 Google：Drive 的功能停用
  $('#sync-nodrive').hidden = !hasAccount || cloud.drive;
  $('#sync-use-google').disabled = !cloud?.available || cloud?.busy;

  // 這台還沒有加密金鑰
  const key = cloud?.key?.state;
  const box = $('#sync-key');
  box.hidden = !signedIn || cloud.drive || !['waiting', 'denied'].includes(key);
  $('#sync-key-wait').hidden = key !== 'waiting';
  $('#sync-key-denied').hidden = key !== 'denied';
  if (key === 'waiting') $('#sync-key-code').textContent = formatCode(cloud.key.code);

  // 其他裝置請求加密金鑰
  $('#sync-approvals').replaceChildren(
    ...(signedIn ? cloud.approvals ?? [] : []).map((a) => {
      const card = document.createElement('div');
      card.className = 'sync-approval';
      const h = document.createElement('h3');
      h.textContent = t('sync.approveTitle', a.name);
      const p = document.createElement('p');
      p.textContent = t('sync.approveDesc', formatCode(a.code));
      const code = document.createElement('p');
      code.className = 'sync-code';
      const label = document.createElement('span');
      label.textContent = t('sync.keyCode');
      const b = document.createElement('b');
      b.className = 'num';
      b.textContent = formatCode(a.code);
      code.append(label, ' ', b);
      const btns = document.createElement('div');
      btns.className = 'sync-approval-btns';
      const answer = (allow) => (e) => {
        e.currentTarget.disabled = true;
        invoke('cloud_key_answer', { id: a.id, allow }).catch(showActionError).finally(refreshCloud);
      };
      const deny = document.createElement('button');
      deny.type = 'button';
      deny.className = 'btn';
      deny.textContent = t('sync.deny');
      deny.addEventListener('click', answer(false));
      const allow = document.createElement('button');
      allow.type = 'button';
      allow.className = 'btn btn-primary';
      allow.textContent = t('sync.allow');
      allow.addEventListener('click', answer(true));
      btns.append(deny, allow);
      card.append(h, p, code, btns);
      return card;
    }),
  );

  // 刪除：有 CopyC 帳號時刪除整個帳號，否則（舊的只用 Google）刪除 Drive 上的資料
  $('#sync-delete-row h3').textContent = t(hasAccount ? 'sync.deleteAccount' : 'sync.delete');
  $('#sync-delete-row p').textContent = t(hasAccount ? 'sync.deleteAccountDesc' : 'sync.deleteDesc');
}

/** 123456 → 123 456（比較好對照） */
const formatCode = (code) => String(code ?? '').replace(/^(\d{3})(\d{3})$/, '$1 $2');

/** 伺服器開通「用 Apple 登入」了沒；還沒開通就不顯示 Apple 的按鈕（開通後不用更新 App）。 */
invoke('cloud_apple_available')
  .then((ok) => {
    appleOk = Boolean(ok);
    if (cloud) renderCloud();
  })
  .catch(() => {});

async function signInApple() {
  await invoke('cloud_sign_in_apple', { page: t('sync.browserDone') }).catch(() => {});
  await refreshCloud();
}
$('#sync-apple').addEventListener('click', signInApple);
$('#sync-use-google').addEventListener('click', () => signIn());
confirmClick($('#sync-key-reset'), 'sync.keyReset', () => invoke('cloud_key_reset').catch(showActionError).finally(refreshCloud), 'sync.keyResetConfirm');
$('#sync-key-retry').addEventListener('click', () => invoke('cloud_key_retry').finally(refreshCloud));

async function signIn() {
  await invoke('cloud_sign_in', { page: t('sync.browserDone') }).catch(() => {});
  refreshCloud();
}

$('#sync-signin').addEventListener('click', signIn);
$('#sync-now').addEventListener('click', () => invoke('cloud_sync_now'));
confirmClick($('#sync-signout'), 'sync.signOut', () => invoke('cloud_sign_out').finally(refreshCloud));
confirmClick($('#sync-delete'), 'sync.deleteBtn', () =>
  invoke(cloud?.account ? 'cloud_delete_account' : 'cloud_delete_all')
    .catch(showActionError)
    .finally(refreshCloud),
);

/* ---------------- 首次使用引導 ---------------- */

const ob = $('#ob');
const OB_STEPS = ['welcome', 'try', 'position', 'privacy', 'sync', 'done'];
const OB_LANGS = [
  ['zh-hant', '繁體中文（台灣）', 'zh-Hant'],
  ['zh-hk', '繁體中文（香港）', 'zh-HK'],
  ['zh-hans', '简体中文', 'zh-Hans'],
  ['en', 'English', 'en'],
  ['ja', '日本語', 'ja'],
  ['ko', '한국어', 'ko'],
  ['fr', 'Français', 'fr'],
  ['ms', 'Bahasa Melayu', 'ms'],
];
const OB_POSITIONS = ['top', 'cursor', 'top-left', 'top-right', 'bottom-left', 'bottom-right'];
let obSteps = OB_STEPS;
let obIndex = 0;
let obCopyBase = 0;
let obCopied = false;

function openOnboarding() {
  // 這個版本沒有設定 Google 登入時略過同步那一步
  obSteps = OB_STEPS.filter((s) => s !== 'sync' || cloud?.available);
  obIndex = 0;
  obCopied = false;
  ob.hidden = false;
  renderOnboarding();
  $('#ob-next').focus();
}

function closeOnboarding() {
  ob.hidden = true;
  getSelection()?.removeAllRanges();
  if (!settings.onboarded) set('onboarded', true);
}

function selectSample() {
  const range = document.createRange();
  range.selectNodeContents($('#ob-sample'));
  const sel = getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
}

function obStep(index) {
  obIndex = Math.max(0, Math.min(index, obSteps.length - 1));
  if (obSteps[obIndex] === 'try') {
    obCopyBase = overview.stats.copies;
    obCopied = false;
  }
  renderOnboarding();
  if (obSteps[obIndex] === 'try') selectSample();
}

function pill(cls, label, checked, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = cls;
  b.setAttribute('role', 'radio');
  b.setAttribute('aria-checked', String(checked));
  if (typeof label === 'string') b.textContent = label;
  else b.append(...label);
  b.addEventListener('click', onClick);
  return b;
}

function renderOnboarding() {
  if (ob.hidden || !settings || !overview) return;
  const step = obSteps[obIndex];
  $$('.ob-step', ob).forEach((el) => (el.hidden = el.dataset.step !== step));
  $('#ob-dots').replaceChildren(
    ...obSteps.map((_, i) => {
      const d = document.createElement('span');
      d.className = i === obIndex ? 'is-active' : i < obIndex ? 'is-done' : '';
      return d;
    }),
  );
  $('#ob-count').textContent = t('ob.step', obIndex + 1, obSteps.length);
  $('#ob-back').hidden = obIndex === 0;
  const last = obIndex === obSteps.length - 1;
  $('#ob-next').textContent = t(last ? 'ob.done' : 'ob.next');
  $('#ob-skip').hidden = last;

  $('#ob-lang').replaceChildren(
    ...OB_LANGS.map(([code, name, dict]) =>
      pill('ob-pill', name, getLang() === dict, () => set('language', code)),
    ),
  );
  $('#ob-try-lead').textContent = t('ob.tryLead', overview.platform === 'macos' ? '⌘C' : 'Ctrl+C');
  const status = $('#ob-try-status');
  status.textContent = t(obCopied ? 'ob.tryDone' : 'ob.tryWaiting');
  status.classList.toggle('is-done', obCopied);
  $('#ob-positions').replaceChildren(
    ...OB_POSITIONS.map((p) => {
      const screen = document.createElement('span');
      screen.className = 'ob-screen';
      screen.dataset.pos = p;
      screen.append(document.createElement('i'));
      return pill('ob-pos', [screen, t(`pos.${p}`)], settings.position === p, () => set('position', p));
    }),
  );
  const signedIn = cloud?.signedIn;
  $('#ob-signin').hidden = Boolean(signedIn);
  $('#ob-apple').hidden = Boolean(signedIn) || !appleOk;
  $('#ob-sync-state').textContent = signedIn ? t('ob.syncDone', cloud.email ?? '') : '';
  $('#ob-done-lead').textContent = t(overview.platform === 'macos' ? 'ob.doneMac' : 'ob.doneWin');
}

$('#ob-next').addEventListener('click', () => (obIndex === obSteps.length - 1 ? closeOnboarding() : obStep(obIndex + 1)));
$('#ob-back').addEventListener('click', () => obStep(obIndex - 1));
$('#ob-skip').addEventListener('click', closeOnboarding);
$('#ob-preview').addEventListener('click', () => invoke('preview_hud', { kind: 'text' }));
$('#ob-signin').addEventListener('click', signIn);
$('#ob-apple').addEventListener('click', signInApple);
$('#onboarding-open').addEventListener('click', openOnboarding);
$('#ob-copy').addEventListener('click', async () => {
  const text = $('#ob-sample').textContent;
  selectSample();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {}
  if (!ok) await navigator.clipboard?.writeText(text).catch(() => {});
});

async function refreshOverview() {
  overview = await invoke('get_overview');
  if (overview.lang !== getLang()) {
    applyLanguage(overview.lang);
    refreshRemote(); // 公告依語言選文字
  }
  setStat($('#stat-copies'), overview.stats.copies);
  setStat($('#stat-confirms'), overview.stats.confirms);
  renderHistory();
  renderUpdate();
  // 引導的「先試一次」：複製次數增加就代表成功了
  if (!ob.hidden && !obCopied && overview.stats.copies > obCopyBase) {
    obCopied = true;
    renderOnboarding();
  }
}

/* ---------------- 遠端資料：公告與文字修正 ---------------- */

let remote = { notices: [], strings: {} };
const NOTICE_KEY = 'copyc-dismissed-notices';
const INFO_ICON = '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M12 11v5M12 8h.01"/></svg>';
const WARN_ICON = '<svg viewBox="0 0 24 24"><path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17h.01"/></svg>';

function dismissedNotices() {
  try {
    return JSON.parse(localStorage.getItem(NOTICE_KEY)) ?? [];
  } catch {
    return [];
  }
}

function renderNotices() {
  const dismissed = dismissedNotices();
  const cards = remote.notices
    .filter((n) => !dismissed.includes(n.id))
    .map((n) => {
      const card = document.createElement('div');
      card.className = `update-card notice-card${n.level === 'warn' ? ' is-warn' : ''}`;
      card.setAttribute('role', 'status');
      const ico = document.createElement('span');
      ico.className = 'update-ico';
      ico.setAttribute('aria-hidden', 'true');
      ico.innerHTML = n.level === 'warn' ? WARN_ICON : INFO_ICON;
      const text = document.createElement('div');
      text.className = 'update-text';
      const title = document.createElement('b');
      title.textContent = n.title;
      const body = document.createElement('span');
      body.textContent = n.body;
      text.append(title, body);
      const close = document.createElement('button');
      close.className = 'btn';
      close.type = 'button';
      close.textContent = t('notice.dismiss');
      close.addEventListener('click', () => {
        try {
          localStorage.setItem(NOTICE_KEY, JSON.stringify([...dismissedNotices(), n.id].slice(-50)));
        } catch {}
        card.remove();
      });
      card.append(ico, text, close);
      if (n.hasUrl) {
        const more = document.createElement('button');
        more.className = 'btn btn-primary';
        more.type = 'button';
        more.textContent = t('notice.more');
        more.addEventListener('click', () => invoke('open_notice', { id: n.id }));
        card.append(more);
      }
      return card;
    });
  $('#notices').replaceChildren(...cards);
}

async function refreshRemote() {
  remote = (await invoke('remote_data').catch(() => null)) ?? { notices: [], strings: {} };
  setOverrides(remote.strings);
  if (overview) applyLanguage(overview.lang);
  renderNotices();
}

/* ---------------- 互傳檔案（M1） ---------------- */

let transfer = null;
let txPeer = null;
try {
  txPeer = localStorage.getItem('copyc.txPeer');
} catch {}

async function refreshTransfer() {
  transfer = await invoke('transfer_status').catch(() => null);
  renderTransfer();
}

function bytes(n) {
  const units = ['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte'];
  let i = 0;
  let v = Number(n) || 0;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  return new Intl.NumberFormat(locale(), {
    style: 'unit',
    unit: units[i],
    unitDisplay: 'short',
    maximumFractionDigits: i === 0 || v >= 100 ? 0 : 1,
  }).format(v);
}

function speed(n) {
  const units = ['kilobyte-per-second', 'megabyte-per-second', 'gigabyte-per-second'];
  let i = 0;
  let v = (Number(n) || 0) / 1000;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  return new Intl.NumberFormat(locale(), { style: 'unit', unit: units[i], unitDisplay: 'short', maximumFractionDigits: v >= 100 ? 0 : 1 }).format(v);
}

function eta(secs) {
  const s = Math.max(1, Math.round(secs));
  return s < 60 ? t('transfer.etaSec', s) : t('transfer.etaMin', Math.ceil(s / 60));
}

function selectedPeer() {
  const peers = transfer?.peers ?? [];
  // 上次選的那台還在就用它，否則預設第一台
  return peers.find((p) => p.id === txPeer)?.id ?? peers[0]?.id ?? null;
}

function txFlash(key) {
  const el = $('#tx-flash');
  el.textContent = key ? t(key) : '';
  el.hidden = !key;
  clearTimeout(txFlash.timer);
  if (key) txFlash.timer = setTimeout(() => (el.hidden = true), 4000);
}

function renderTransfer() {
  if (!transfer) return;
  const ready = transfer.ready === 'ok';
  const peers = transfer.peers ?? [];
  const chosen = selectedPeer();
  const empty = !ready ? 'transfer.signedOut' : peers.length ? (transfer.lanOff ? 'transfer.lanOffHint' : '') : 'transfer.noPeers2';
  $('#tx-empty').hidden = !empty;
  $('#tx-empty-text').textContent = empty ? t(empty) : '';
  $('#tx-go-sync').hidden = ready && !transfer.lanOff;
  $('#tx-peers-row').hidden = !peers.length;
  $('#tx-drop').classList.toggle('is-off', !chosen);
  $('#tx-pick').disabled = !chosen;
  $('#tx-clip').disabled = !chosen;

  $('#tx-peers').replaceChildren(
    ...peers.map((p) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'tx-peer';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(p.id === chosen));
      const name = document.createElement('span');
      name.textContent = p.name || '—';
      const via = document.createElement('small');
      via.textContent = p.lan ? 'Wi-Fi' : p.ble ? t('transfer.viaBle') : t('transfer.viaDrive');
      b.append(name, via);
      b.addEventListener('click', () => {
        txPeer = p.id;
        try {
          localStorage.setItem('copyc.txPeer', p.id);
        } catch {}
        renderTransfer();
      });
      return b;
    }),
  );

  $('#tx-dir').textContent = transfer.dir ?? '';
  const items = transfer.items ?? [];
  $('#tx-none').hidden = items.length > 0;
  $('#tx-clear').hidden = !items.some((i) => ['done', 'failed', 'canceled'].includes(i.state));
  $('#tx-list').replaceChildren(...items.map(transferRow));

  const inbox = transfer.inbox ?? [];
  $('#tx-inbox-panel').hidden = !inbox.length;
  $('#tx-inbox').replaceChildren(...inbox.map(inboxRow));
}

function hoursLeft(expires) {
  const ms = expires - Date.now();
  if (ms <= 0) return null;
  const h = Math.floor(ms / 3_600_000);
  return h >= 1 ? t('transfer.hoursLeft', h) : t('transfer.minsLeft', Math.max(1, Math.ceil(ms / 60_000)));
}

function inboxRow(e) {
  const expired = e.state === 'expired' || Date.now() >= e.expires;
  const li = document.createElement('li');
  li.className = `tx-item is-in${expired ? ' is-failed' : ''}`;
  const ico = document.createElement('span');
  ico.className = 'tx-dir-ico';
  ico.setAttribute('aria-hidden', 'true');
  ico.innerHTML = '<svg viewBox="0 0 24 24"><path d="M7 18.5h10.2a4 4 0 0 0 .6-8 5.8 5.8 0 0 0-11.2 1.3A3.4 3.4 0 0 0 7 18.5z"/><path d="M10 13l2 2 2-2M12 15V10.5"/></svg>';
  const body = document.createElement('div');
  body.className = 'tx-body';
  const name = document.createElement('b');
  name.className = 'tx-name';
  name.textContent = e.name;
  name.title = e.name;
  const meta = document.createElement('span');
  meta.className = 'tx-meta';
  const parts = [t('transfer.fromPeer', e.from || '—'), bytes(e.size)];
  if (expired) parts.push(t('transfer.expired'));
  else if (e.state === 'downloading') parts.push(t('transfer.downloading'));
  else if (e.state === 'done') parts.push(t('transfer.state.done'));
  else {
    if (e.error) parts.push(t(`transfer.err.${e.error === 'network' ? 'offline' : e.error}`));
    parts.push(hoursLeft(e.expires));
  }
  meta.textContent = parts.filter(Boolean).join(' · ');
  body.append(name, meta);
  const actions = document.createElement('div');
  actions.className = 'tx-row-actions';
  const btn = (key, fn, primary = false) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `btn btn-small${primary ? ' btn-primary' : ''}`;
    b.textContent = t(key);
    b.addEventListener('click', fn);
    actions.append(b);
  };
  if (e.state === 'done' && e.hasFile) {
    btn('transfer.open', () => invoke('transfer_inbox_open', { mid: e.mid, reveal: false }), true);
    btn('transfer.reveal', () => invoke('transfer_inbox_open', { mid: e.mid, reveal: true }));
  } else if (!expired && e.state !== 'downloading') {
    btn(e.state === 'done' ? 'transfer.downloadAgain' : 'transfer.download', async () => {
      const err = await invoke('transfer_download', { mid: e.mid }).then(
        () => null,
        (x) => String(x),
      );
      if (err) {
        txFlash(err === 'expired' ? 'transfer.expiredFlash' : 'transfer.err.offline');
        refreshTransfer();
      }
    }, true);
  }
  li.append(ico, body, actions);
  return li;
}

function transferRow(it) {
  const li = document.createElement('li');
  li.className = `tx-item is-${it.state} is-${it.dir}`;
  const ico = document.createElement('span');
  ico.className = 'tx-dir-ico';
  ico.setAttribute('aria-hidden', 'true');
  ico.innerHTML =
    it.dir === 'out'
      ? '<svg viewBox="0 0 24 24"><path d="M12 18.5V6M6.5 11.5 12 6l5.5 5.5"/></svg>'
      : '<svg viewBox="0 0 24 24"><path d="M12 5.5V18M6.5 12.5 12 18l5.5-5.5"/></svg>';

  const body = document.createElement('div');
  body.className = 'tx-body';
  const name = document.createElement('b');
  name.className = 'tx-name';
  name.textContent = it.name;
  name.title = it.name;
  const meta = document.createElement('span');
  meta.className = 'tx-meta';
  const parts = [t(it.dir === 'out' ? 'transfer.toPeer' : 'transfer.fromPeer', it.peer || '—')];
  if (it.via === 'drive') parts.push(t('transfer.viaDrive'));
  if (it.via === 'ble') parts.push(t('transfer.viaBle'));
  if (it.state === 'done' && it.dir === 'out' && it.via === 'drive' && it.expires) {
    parts.push(bytes(it.size));
    parts.push(t('transfer.uploaded'));
  } else if (it.state === 'active') {
    parts.push(`${bytes(it.done)} / ${bytes(it.size)}`);
    if (it.speed > 0) {
      parts.push(speed(it.speed));
      parts.push(eta((it.size - it.done) / it.speed));
    }
  } else if (it.state === 'failed') {
    parts.push(t(`transfer.err.${it.error ?? 'offline'}`));
  } else {
    parts.push(bytes(it.size));
    parts.push(t(`transfer.state.${it.state}`));
  }
  meta.textContent = parts.join(' · ');
  body.append(name, meta);
  if (['active', 'retrying', 'waiting'].includes(it.state)) {
    const bar = document.createElement('span');
    bar.className = 'tx-bar';
    const fill = document.createElement('i');
    fill.style.setProperty('--p', it.size ? Math.min(1, it.done / it.size) : 0);
    bar.append(fill);
    body.append(bar);
  }

  const actions = document.createElement('div');
  actions.className = 'tx-row-actions';
  const btn = (key, fn, primary = false) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `btn btn-small${primary ? ' btn-primary' : ''}`;
    b.textContent = t(key);
    b.addEventListener('click', fn);
    actions.append(b);
  };
  if (['active', 'retrying', 'waiting'].includes(it.state)) btn('transfer.cancel', () => invoke('transfer_cancel', { id: it.id }));
  if (it.state === 'done' && it.dir === 'in') {
    btn('transfer.open', () => invoke('transfer_open', { id: it.id, reveal: false }), true);
    btn('transfer.reveal', () => invoke('transfer_open', { id: it.id, reveal: true }));
  }
  li.append(ico, body, actions);
  return li;
}

async function sendPaths(paths) {
  const peer = selectedPeer();
  if (!peer || !paths?.length) return;
  const n = await invoke('transfer_send', { paths, peer }).catch(() => 0);
  if (!n) txFlash('transfer.nothing');
}

$('#tx-pick').addEventListener('click', () => {
  const peer = selectedPeer();
  if (peer) invoke('transfer_pick', { peer });
});
$('#tx-clip').addEventListener('click', async () => {
  const peer = selectedPeer();
  if (!peer) return;
  const n = await invoke('transfer_clipboard', { peer }).catch(() => 0);
  if (!n) txFlash('transfer.clipEmpty');
});
$('#tx-clear').addEventListener('click', () => invoke('transfer_clear'));
$('#tx-dir-open').addEventListener('click', () => invoke('transfer_open_dir'));
$('#tx-dir-change').addEventListener('click', () => invoke('transfer_pick_dir'));
$('#tx-go-sync').addEventListener('click', () => goTo('sync'));

/** 捲到某一段（系統匣的「傳送檔案…」會帶 #transfer 打開）。 */
function goTo(id) {
  if (!$('#member-page').hidden) closeMember();
  // 通知框的「回報…」：report-<編號>
  if (id.startsWith('report-')) return openReport(Number(id.slice(7)) || 0);
  const target = document.getElementById(id);
  if (!target?.classList.contains('section')) return;
  holdNav();
  scroller.scrollTo({ top: target.offsetTop - 70, behavior: 'smooth' });
  activate(id);
}

/* ---------------- 錯誤回報 ---------------- */

let reportId = 0;

async function openReport(id) {
  const p = await invoke('report_pending', { id }).catch(() => null);
  reportId = p?.id ?? 0;
  const manual = !reportId;
  $('#rp-lead').textContent = manual ? t('report.manualLead') : t('report.errorLead', t(`report.kind.${p.kind}`));
  $('#rp-desc').value = '';
  $('#rp-email').value = p?.email ?? '';
  $('#rp-skip').textContent = t(manual ? 'report.cancel' : 'report.skip');
  $('#rp-send').textContent = t(manual ? 'report.submit' : 'report.send');
  setReportStatus('');
  $('#rp-send').disabled = false;
  $('#rp').hidden = false;
  requestAnimationFrame(() => $('#rp-desc').focus());
}

function setReportStatus(text, error = false) {
  const s = $('#rp-status');
  s.textContent = text;
  s.classList.toggle('is-error', error);
}

function skipReport() {
  if (reportId) invoke('report_dismiss', { id: reportId }).catch(() => {});
  reportId = 0;
  $('#rp').hidden = true;
}

$('#report-open').addEventListener('click', () => openReport(0));
$('#rp-skip').addEventListener('click', skipReport);
$('#rp').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.stopPropagation();
    skipReport();
  }
});
$('#rp-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const send = $('#rp-send');
  if (send.disabled) return;
  send.disabled = true;
  setReportStatus(t('report.sending'));
  const ok = await invoke('report_send', {
    id: reportId,
    description: $('#rp-desc').value,
    email: $('#rp-email').value,
  }).then(
    () => true,
    () => false,
  );
  if (ok) {
    reportId = 0;
    setReportStatus(t('report.sent'));
    setTimeout(() => ($('#rp').hidden = true), 1400);
  } else {
    // 失敗：報告還在這個視窗裡，可以再按一次
    setReportStatus(t('report.failed'), true);
    send.disabled = false;
  }
});

// 把檔案拖進偏好設定的任何地方：直接傳給選好的電腦
function listenDrops() {
  const drop = $('#tx-drop');
  listen('tauri://drag-enter', () => {
    goTo('transfer');
    drop.classList.add('is-over');
  });
  listen('tauri://drag-leave', () => drop.classList.remove('is-over'));
  listen('tauri://drag-drop', (e) => {
    drop.classList.remove('is-over');
    if (!selectedPeer()) return txFlash(transfer?.ready === 'ok' ? 'transfer.pickPeer' : null);
    sendPaths(e.payload?.paths ?? []);
  });
}

/* ---------------- 通知框配色（依會員等級） ---------------- */

const tierOf = () => (cloud?.signedIn ? cloud.tier ?? 'free' : 'free');
const TIER_NAME = { free: 'Free', plus: 'Plus', pro: 'Pro', max: 'Max' };

/** 設定裡選的配色，依目前的會員等級決定實際顯示的配色。 */
function currentTheme() {
  return resolveTheme({ theme: settings?.hudTheme, surface: settings?.hudSurface, accent: settings?.hudAccent }, tierOf());
}

function swatch(id, theme, need) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'theme-swatch';
  b.setAttribute('role', 'radio');
  b.setAttribute('aria-checked', String((settings?.hudTheme ?? 'default') === id));
  const locked = !allowed(tierOf(), need);
  b.classList.toggle('is-locked', locked);
  const pill = document.createElement('span');
  pill.className = 'pill';
  pill.style.background = theme.surface;
  const dot = document.createElement('i');
  dot.style.background = theme.brand;
  const bar = document.createElement('b');
  bar.style.background = theme.light ? '#3f3f46' : '#e4e4e7';
  pill.append(dot, bar);
  const name = document.createElement('span');
  name.textContent = t(`theme.${id}`);
  b.append(pill, name);
  if (locked) {
    const lock = document.createElement('span');
    lock.className = 'tier-badge lock';
    lock.dataset.tier = need;
    lock.textContent = TIER_NAME[need];
    b.append(lock);
    b.title = t('display.themeLocked', TIER_NAME[need]);
  }
  b.addEventListener('click', () => {
    if (locked) return openMember();
    set('hudTheme', id);
  });
  return b;
}

function renderThemes() {
  if (!settings) return;
  const custom = {
    surface: settings.hudSurface || '#18181b',
    brand: settings.hudAccent || '#10b981',
    light: false,
  };
  $('#themes').replaceChildren(...THEMES.map((th) => swatch(th.id, th, th.tier)), swatch('custom', custom, CUSTOM_TIER));
  const showCustom = settings.hudTheme === 'custom' && allowed(tierOf(), CUSTOM_TIER);
  $('#theme-custom').hidden = !showCustom;
  if (showCustom) {
    $('#theme-surface').value = custom.surface;
    $('#theme-accent').value = custom.brand;
  }
  // 總覽上方的預覽也換成目前的配色
  renderHeroPreview();
}

for (const [id, key] of [['#theme-surface', 'hudSurface'], ['#theme-accent', 'hudAccent']]) {
  $(id).addEventListener('change', (e) => set(key, e.target.value.toLowerCase()));
}

/* ---------------- 會員中心（第二層頁面） ---------------- */

const TIERS = [
  ['free', 0, ['member.perk.all']],
  ['plus', 200, ['member.perk.all', 'member.perk.badge', 'member.perk.themes']],
  ['pro', 1000, ['member.perk.all', 'member.perk.badge', 'member.perk.themesAll', 'member.perk.custom']],
  ['max', 5000, ['member.perk.all', 'member.perk.badge', 'member.perk.themesAll', 'member.perk.custom']],
];
const ONCE = [99, 199, 299, 499];
const MONTHLY = [99, 199, 299];
const usd = (cents) => new Intl.NumberFormat(locale(), { style: 'currency', currency: 'USD' }).format(cents / 100);

function renderMember() {
  const tier = tierOf();
  const spent = cloud?.signedIn ? cloud.spentCents ?? 0 : 0;
  for (const id of ['#member-card-badge', '#member-badge']) {
    $(id).dataset.tier = tier;
    $(id).textContent = TIER_NAME[tier];
  }
  $('#member-card-desc').textContent = cloud?.signedIn ? t('member.spent', usd(spent)) : t('member.signInShort');
  $('#member-spent').textContent = t('member.spent', usd(spent));
  // 下一級：超過門檻才升級，所以要「多 1 美分」
  const next = TIERS.find(([, min]) => spent <= min && min > 0);
  $('#member-next').textContent = next ? t('member.next', usd(next[1] + 1 - spent), TIER_NAME[next[0]]) : t('member.maxed');
  const prev = [...TIERS].reverse().find(([, min]) => spent > min)?.[1] ?? 0;
  $('#member-bar').style.width = next ? `${Math.min(100, ((spent - prev) / (next[1] + 1 - prev)) * 100)}%` : '100%';
  $('#member-signin').hidden = Boolean(cloud?.signedIn);

  $('#tier-grid').replaceChildren(
    ...TIERS.map(([id, min, perks]) => {
      const card = document.createElement('div');
      card.className = `tier-card${id === tier ? ' is-current' : ''}`;
      const badge = document.createElement('span');
      badge.className = 'tier-badge';
      badge.dataset.tier = id;
      badge.textContent = TIER_NAME[id];
      const req = document.createElement('p');
      req.textContent = min ? t(`member.req.${id}`) : t('member.req.free');
      const ul = document.createElement('ul');
      for (const key of perks) {
        const li = document.createElement('li');
        li.textContent = t(key);
        ul.append(li);
      }
      card.append(badge, req, ul);
      return card;
    }),
  );

  renderBuy();
}

/* 會員支持的商品：一次性 US$0.99～4.99、每月 US$0.99～2.99（Microsoft Store 版顯示當地價格） */
const ONCE_IDS = ['top.dreamsworld.copyc.tip.1', 'top.dreamsworld.copyc.tip.2', 'top.dreamsworld.copyc.tip.3', 'top.dreamsworld.copyc.tip.4'];
const MONTHLY_IDS = ['top.dreamsworld.copyc.monthly.1', 'top.dreamsworld.copyc.monthly.2', 'top.dreamsworld.copyc.monthly.3'];
/** null：還在查；[]：無法使用 Microsoft Store */
let storeProducts = null;
/** 目前的每月支持（伺服器對帳後回傳） */
let storeSub = null;
let buying = false;
const canBuy = () => overview?.channel === 'msstore' && Boolean(cloud?.signedIn) && Boolean(cloud?.account);

function renderBuy() {
  const prices = new Map((storeProducts ?? []).map((p) => [p.id, p.price]));
  const priceOf = (cents, id) => prices.get(id) || usd(cents);
  const buy = (cents, id, monthly) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn';
    b.textContent = monthly ? t('member.perMonth', priceOf(cents, id)) : priceOf(cents, id);
    b.disabled = !canBuy() || buying || !prices.has(id);
    b.addEventListener('click', () => buyProduct(id));
    return b;
  };
  $('#buy-once').replaceChildren(...ONCE.map((c, i) => buy(c, ONCE_IDS[i], false)));

  // 每月支持：訂閱中只顯示目前的檔位與「取消連續支持」，其他檔位要等取消後才能選
  const i = storeSub ? MONTHLY_IDS.indexOf(storeSub.productId) : -1;
  $('#sub-current').hidden = i < 0;
  if (i >= 0) {
    $('#sub-current-text').textContent = t('member.current', t('member.perMonth', priceOf(MONTHLY[i], MONTHLY_IDS[i])));
    $('#sub-current-state').hidden = storeSub.autoRenew !== false;
    $('#sub-cancel').hidden = storeSub.autoRenew === false;
  }
  const active = i >= 0 && storeSub.autoRenew !== false;
  $('#buy-monthly').hidden = active;
  $('#buy-monthly').replaceChildren(
    ...MONTHLY.map((c, k) => {
      const b = buy(c, MONTHLY_IDS[k], true);
      // 已取消、這一期還沒結束的同一個檔位：到 Microsoft 帳戶恢復
      if (k === i) b.disabled = true;
      return b;
    }),
  );
  const ch = overview?.channel;
  $('#member-buy-note').textContent =
    ch === 'msstore' ? t(storeProducts && storeProducts.length === 0 ? 'member.storeUnavailable' : 'member.storeNote') : t(ch === 'website' ? 'member.storeOnly' : 'member.soon');
}

const STORE_MSG = {
  verifying: 'member.verifying',
  failed: 'member.failed',
  otherAccount: 'member.otherAccount',
  storeUnavailable: 'member.storeUnavailable',
};

function showBuyMessage(key) {
  const el = $('#member-buy-msg');
  el.textContent = key ? t(key) : '';
  el.hidden = !key;
  clearTimeout(showBuyMessage.timer);
  if (key) showBuyMessage.timer = setTimeout(() => (el.hidden = true), 8000);
}

async function loadStore() {
  if (overview?.channel !== 'msstore') return;
  if (storeProducts === null || storeProducts.length === 0) {
    storeProducts = await invoke('store_products').catch(() => []);
  }
  if (cloud?.signedIn && cloud?.account) {
    // 對帳：補記沒記上的購買、拿目前的每月支持
    try {
      storeSub = await invoke('store_sync');
    } catch {
      // 下次打開會員中心再試
    }
    await refreshCloud();
  }
  if (!$('#member-page').hidden) renderMember();
}

async function buyProduct(id) {
  if (buying) return;
  buying = true;
  showBuyMessage(null);
  renderBuy();
  try {
    storeSub = await invoke('store_buy', { product: id });
    showBuyMessage('member.thanks');
  } catch (e) {
    if (e !== 'cancelled') showBuyMessage(STORE_MSG[e] ?? 'member.failed');
  } finally {
    buying = false;
    await refreshCloud();
    renderMember();
  }
}

$('#sub-cancel').addEventListener('click', () => invoke('open_subscriptions').catch(() => {}));

let memberReturn = 0;
function openMember() {
  memberReturn = $('#content-scroll').scrollTop;
  renderMember();
  loadStore();
  document.body.classList.add('is-subpage');
  $('#member-page').hidden = false;
  $('#content-scroll').scrollTo({ top: 0 });
}
function closeMember() {
  document.body.classList.remove('is-subpage');
  $('#member-page').hidden = true;
  $('#content-scroll').scrollTo({ top: memberReturn });
}
$('#member-card').addEventListener('click', openMember);
$('#member-back').addEventListener('click', closeMember);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#member-page').hidden) closeMember();
});

async function init() {
  [settings, overview] = await Promise.all([invoke('get_settings'), invoke('get_overview')]);
  remote = (await invoke('remote_data').catch(() => null)) ?? remote;
  setOverrides(remote.strings);
  applyLanguage(overview.lang);
  renderNotices();
  $('#version').textContent = `v${overview.version}`;
  $('#stat-copies').textContent = formatNumber(overview.stats.copies);
  $('#stat-confirms').textContent = formatNumber(overview.stats.confirms);
  refreshAutostart();
  renderHistory();
  renderUpdate();
  syncAll();
  loadHistory();
  activate('overview');
  await refreshCloud();
  // 全新安裝第一次開啟：顯示引導（舊版升級上來的不會）
  if (!settings.onboarded) openOnboarding();

  listen('settings:changed', (e) => {
    settings = e.payload;
    syncAll();
    refreshOverview();
    refreshHistory(); // 隱私打碼、保存開關、保留筆數都會影響列表
  });
  listen('history:changed', refreshHistory);
  listen('overview:changed', debounce(refreshOverview, 150));
  listen('cloud:changed', debounce(() => {
    refreshCloud();
    refreshTransfer();
  }, 80));
  listen('remote:changed', refreshRemote);
  listen('transfer:changed', debounce(refreshTransfer, 60));
  listen('settings:goto', (e) => goTo(e.payload));
  listenDrops();
  await refreshTransfer();
  const hash = location.hash.slice(1);
  if (hash) requestAnimationFrame(() => goTo(hash));
  setInterval(() => {
    if (!overview) return;
    renderHistory();
    renderCloud();
  }, 30_000);
}

// 偏好設定的快捷鍵：⌘/Ctrl + W 關閉
document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'w') window.__TAURI__.window.getCurrentWindow().close();
});

init();
