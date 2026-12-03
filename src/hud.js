// 通知框前端：接收 hud:show / hud:hover，負責動畫、計時與回報內容區塊位置。
import { applyTheme, resolveTheme } from './shared/themes.js';
import { buildLead, compose, fill, summary, timeAgo } from './shared/compose.js';
import { applyI18n, locale, setLang, setOverrides, t } from './shared/i18n.js';

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const $ = (id) => document.getElementById(id);
const hud = $('hud');
const main = $('main');
const copy = $('copy');
const leadSlot = $('lead');
const titleEl = $('title');
const badgeEl = $('badge');
const detailEl = $('detail');
const trayList = $('tray-list');
const dot = $('dot');
const act = $('act');
const trayLabel = document.querySelector('.tray-label');

const EXIT_MS = 240;
const HOVER_LEAVE_MS = 800;

let seq = 0;
let shown = false;
let hovering = false;
let lastKey = '';
let hideTimer = 0;
let exitTimer = 0;
let audio = null;
let lastEvent = null;
let hoverItems = [];
let picking = false;

const seg = (text, cls) => ({ t: text, cls });

function bytes(n) {
  const units = ['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte'];
  let i = 0;
  let v = Number(n) || 0;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  return new Intl.NumberFormat(locale(), { style: 'unit', unit: units[i], unitDisplay: 'short', maximumFractionDigits: i && v < 100 ? 1 : 0 }).format(v);
}

function restart(el, cls) {
  el.classList.remove(cls);
  void el.offsetWidth; // 強制 reflow 讓動畫可重播
  el.classList.add(cls);
}

function render(ev) {
  const view = compose(ev.payload, ev.count, ev.via);
  leadSlot.replaceChildren(buildLead(view.lead));
  fill(titleEl, view.title);
  fill(detailEl, view.detail);
  const action = ev.action;
  if (action?.kind === 'report') {
    // CopyC 發生問題：詢問要不要回報
    fill(titleEl, [seg(t('hud.problem'), 'strong')]);
    fill(detailEl, [seg(t(`report.kind.${action.problem}`))]);
  }
  if (action?.kind === 'download') {
    // 其他裝置經由 Google Drive 傳來的檔案
    fill(titleEl, [seg(t('hud.incoming', action.from)), seg(ev.payload.first, 'strong')]);
    fill(detailEl, [seg(`${bytes(action.size)} · ${t('hud.keep24')}`)]);
  }
  act.hidden = !action;
  act.classList.remove('is-busy');
  act.textContent = action ? t({ download: 'hud.download', report: 'hud.report' }[action.kind] ?? 'hud.sendTo') : '';
  if (view.badge) {
    badgeEl.textContent = view.badge;
    badgeEl.hidden = false;
    restart(badgeEl, 'bump');
  } else {
    badgeEl.hidden = true;
  }
}

function renderHistory(items) {
  trayList.replaceChildren(
    ...items.map((item, i) => {
      const li = document.createElement('li');
      li.style.setProperty('--i', i);
      const view = compose(item.payload);
      const text = document.createElement('span');
      text.className = 'text';
      fill(text, summary(item.payload));
      const time = document.createElement('time');
      time.textContent = timeAgo(item.at);
      li.append(buildLead(view.lead, 'mini'), text, time);
      return li;
    }),
  );
}

function reportRect() {
  const target = document.body.classList.contains('is-minimal') ? dot : hud;
  const r = target.getBoundingClientRect();
  invoke('hud_rect', { x: r.left, y: r.top, w: r.width, h: r.height }).catch(() => {});
}

function schedule(ms) {
  clearTimeout(hideTimer);
  hideTimer = setTimeout(leave, ms);
}

function leave() {
  if (hovering) return;
  hud.classList.remove('is-entering', 'is-shake');
  hud.classList.add('is-out');
  dot.classList.add('is-out');
  clearTimeout(exitTimer);
  exitTimer = setTimeout(() => {
    reset();
    const done = seq;
    // 等透明的最後一幀畫完再請 Rust 隱藏視窗，下次顯示時才不會閃出舊內容
    requestAnimationFrame(() => requestAnimationFrame(() => invoke('hud_finished', { seq: done }).catch(() => {})));
  }, EXIT_MS);
}

function reset() {
  shown = false;
  hovering = false;
  picking = false;
  act.hidden = true;
  lastKey = '';
  hud.className = 'hud';
  dot.className = 'dot';
  trayList.replaceChildren();
}

function tick(repeat) {
  try {
    audio ??= new AudioContext();
    const t = audio.currentTime;
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(repeat ? 1318 : 1046, t);
    osc.frequency.exponentialRampToValueAtTime(repeat ? 1760 : 1568, t + 0.05);
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.07, t + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.13);
    osc.connect(gain).connect(audio.destination);
    osc.start(t);
    osc.stop(t + 0.14);
  } catch {
    /* 沒有音訊裝置時靜默略過 */
  }
}

function show(ev) {
  lastEvent = ev;
  seq = ev.seq;
  setLang(ev.lang);
  applyI18n();
  clearTimeout(exitTimer);
  document.body.dataset.h = ev.anchor.h;
  document.body.dataset.v = ev.anchor.v;
  document.body.dataset.platform = ev.platform;
  document.body.classList.toggle('is-minimal', ev.minimal);
  // Mac 的靈動島 / 瀏海：從鏡頭區長出來
  document.body.classList.toggle('is-island', Boolean(ev.island));
  if (ev.island) {
    document.body.dataset.island = ev.island.kind;
    document.documentElement.style.setProperty('--island-w', `${ev.island.width}px`);
    document.documentElement.style.setProperty('--island-h', `${ev.island.height}px`);
  }
  document.documentElement.style.setProperty('--alpha', String(ev.opacity));
  // 配色：依會員等級決定能用哪一款；靈動島一律黑底（和鏡頭區融成一塊），只換強調色
  let theme = resolveTheme(ev.theme, ev.theme?.tier ?? 'free');
  if (ev.variant === 'island') theme = { ...theme, surface: '#000000', tray: '#0b0b0c', light: false };
  applyTheme(hud, theme);
  applyTheme(dot, theme);

  const key = JSON.stringify(ev.payload);
  const wasShown = shown && !hud.classList.contains('is-out');
  hud.dataset.variant = ev.variant;
  hud.classList.remove('is-out');
  dot.classList.remove('is-out');

  if (ev.minimal) {
    restart(dot, 'is-on');
  } else {
    render(ev);
    hud.classList.add('is-shown');
    if (!wasShown) {
      hud.classList.remove('is-shake', 'is-hover');
      restart(hud, 'is-entering');
    } else if (ev.count > 1) {
      // 連按：不關閉重開，原地震一下並更新次數
      hud.classList.remove('is-entering');
      restart(hud, 'is-shake');
    } else if (key !== lastKey) {
      restart(copy, 'is-swap');
    }
  }

  lastKey = key;
  shown = true;
  if (ev.sound) tick(ev.count > 1);
  if (!hovering) schedule(ev.durationMs);
  requestAnimationFrame(reportRect);
}

function onHover({ inside, history }) {
  hoverItems = history;
  if (!shown) return;
  hovering = inside;
  if (picking) {
    if (!inside) {
      stopPicking();
      schedule(HOVER_LEAVE_MS);
    }
    return;
  }
  if (inside) {
    clearTimeout(hideTimer);
    if (history.length) {
      trayLabel.textContent = t('hud.recent');
      renderHistory(history);
      hud.classList.add('is-hover');
    }
  } else {
    hud.classList.remove('is-hover');
    schedule(HOVER_LEAVE_MS);
  }
}

/* ---------------- 按鈕：發送到… / 下載 ---------------- */

function stopPicking() {
  picking = false;
  hud.classList.remove('is-picking');
}

/** 按完按鈕後：換成一句結果，稍後收起。 */
function finish(text) {
  stopPicking();
  act.hidden = true;
  fill(titleEl, [seg(text)]);
  fill(detailEl, []);
  hovering = false;
  schedule(1600);
}

async function pickPeer() {
  const peers = await invoke('hud_peers').catch(() => []);
  if (!peers.length) return finish(t('hud.noPeers'));
  trayLabel.textContent = t('hud.sendTo');
  trayList.replaceChildren(
    ...peers.map((p) => {
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'peer';
      const name = document.createElement('span');
      name.textContent = p.name || '—';
      const via = document.createElement('small');
      via.textContent = p.lan ? 'Wi-Fi' : p.ble ? t('transfer.viaBle') : t('hud.viaCloud');
      b.append(name, via);
      b.addEventListener('click', async () => {
        const n = await invoke('hud_send', { peer: p.id }).catch(() => 0);
        finish(n ? t('hud.sending', p.name) : t('hud.nothing'));
      });
      li.append(b);
      return li;
    }),
  );
  picking = true;
  hud.classList.remove('is-hover');
  hud.classList.add('is-picking');
  requestAnimationFrame(reportRect);
}

act.addEventListener('click', async () => {
  const action = lastEvent?.action;
  if (!action || act.classList.contains('is-busy')) return;
  clearTimeout(hideTimer);
  if (action.kind === 'send') {
    if (picking) return stopPicking();
    return pickPeer();
  }
  if (action.kind === 'report') {
    invoke('report_open', { id: action.id }).catch(() => {});
    hovering = false;
    return leave();
  }
  act.classList.add('is-busy');
  const err = await invoke('transfer_download', { mid: action.mid }).then(
    () => null,
    (e) => String(e),
  );
  finish(err === 'expired' ? t('hud.expired') : err ? t('hud.failed') : t('hud.downloading'));
});

hud.addEventListener('animationend', (e) => {
  if (e.target !== hud && e.target !== main) return;
  if (e.animationName === 'shake') hud.classList.remove('is-shake');
  if (['pill-drop', 'bubble-in', 'card-in', 'card-in-up', 'island-grow'].includes(e.animationName)) {
    hud.classList.remove('is-entering');
  }
});

// 托盤展開 / 內容變寬時同步回報區塊，讓懸停判斷跟著實際範圍走
new ResizeObserver(() => shown && reportRect()).observe(hud);

// 遠端資料的文字修正也套用在通知框
const loadRemoteStrings = () =>
  invoke('remote_data')
    .then((r) => setOverrides(r.strings))
    .catch(() => {});
loadRemoteStrings();
listen('remote:changed', loadRemoteStrings);

listen('hud:show', (e) => show(e.payload));
listen('hud:hover', (e) => onHover(e.payload));
listen('settings:changed', async () => {
  const overview = await invoke('get_overview');
  setLang(overview.lang);
  applyI18n();
  if (shown && lastEvent) {
    render(lastEvent);
    if (hovering) renderHistory(hoverItems);
    requestAnimationFrame(reportRect);
  }
});
