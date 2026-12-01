// 錯誤回報的共用邏輯（不依賴 Cloudflare 執行環境，tests/reports.test.mjs 直接測）：
// 檢查 App 送來的報告、決定歸到哪一個「問題」、問題的標題、寄信的格式。

export const PLATFORMS = ['windows', 'macos', 'linux', 'android', 'ios'];
export const KINDS = ['crash', 'sync', 'transfer', 'ble', 'lan', 'update', 'other', 'manual'];
/** 問題的狀態：hidden＝還沒看過（不公開）；seen＝看過、還沒解決（公開 ✗）；fixed＝已解決（公開 ✓） */
export const STATUSES = ['hidden', 'seen', 'fixed'];

export const LIMITS = {
  body: 256 * 1024, // 整份報告（JSON）
  log: 64 * 1024, // 日誌
  message: 500,
  description: 1000,
  os: 80,
  version: 24,
};

const CODE = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
const DEVICE = /^[0-9a-f]{16}$/;
const EMAIL = /^[^\s@<>()",;:]{1,64}@[^\s@<>()",;:]{1,189}\.[A-Za-z]{2,24}$/;

const clip = (v, n) => (typeof v === 'string' ? v.replace(/\u0000/g, '').slice(0, n) : '');

/**
 * 檢查並整理 App 送來的報告。成功回傳 { ok: true, report }，失敗回傳 { ok: false, error }。
 * 欄位見 docs/error-reports.md。
 */
export function parseReport(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'bad_json' };
  if (body.v !== 1) return { ok: false, error: 'bad_version' };
  const platform = String(body.platform ?? '');
  if (!PLATFORMS.includes(platform)) return { ok: false, error: 'bad_platform' };
  const kind = String(body.kind ?? '');
  if (!KINDS.includes(kind)) return { ok: false, error: 'bad_kind' };
  const code = String(body.code ?? '');
  if (!CODE.test(code)) return { ok: false, error: 'bad_code' };
  const device = String(body.device ?? '');
  if (!DEVICE.test(device)) return { ok: false, error: 'bad_device' };
  const version = clip(body.version, LIMITS.version);
  if (!/^\d+\.\d+\.\d+/.test(version)) return { ok: false, error: 'bad_app_version' };
  let email = '';
  if (body.email != null && body.email !== '') {
    email = String(body.email).trim();
    if (email.length > 254 || !EMAIL.test(email)) return { ok: false, error: 'bad_email' };
  }
  return {
    ok: true,
    report: {
      platform,
      kind,
      code,
      device,
      version,
      os: clip(body.os, LIMITS.os),
      message: clip(body.message, LIMITS.message),
      log: clip(body.log, LIMITS.log),
      description: clip(body.description, LIMITS.description).trim(),
      email,
      lang: clip(body.lang, 16),
    },
  };
}

/** 同一種錯誤（平台＋類型＋代碼）合併成一個問題，不分版本。 */
export function signature(r) {
  return `${r.platform}|${r.kind}|${r.code}`;
}

const PLATFORM_NAME = {
  'zh-Hant': { windows: 'Windows', macos: 'Mac', linux: 'Linux', android: 'Android', ios: 'iPhone／iPad' },
  en: { windows: 'Windows', macos: 'Mac', linux: 'Linux', android: 'Android', ios: 'iPhone/iPad' },
};

const KIND_TITLE = {
  'zh-Hant': {
    crash: '程式意外關閉',
    sync: '同步失敗',
    transfer: '傳送檔案失敗',
    ble: '藍牙連線失敗',
    lan: '同一個網路直接互傳失敗',
    update: '檢查或安裝更新失敗',
    other: '其他錯誤',
    manual: '使用者回報的問題',
  },
  en: {
    crash: 'App closed unexpectedly',
    sync: 'Sync failed',
    transfer: 'File transfer failed',
    ble: 'Bluetooth connection failed',
    lan: 'Same-network transfer failed',
    update: 'Update check or install failed',
    other: 'Other error',
    manual: 'Reported by a user',
  },
};

/** 已知的錯誤代碼：比類型更精確的標題（不在這裡的就用類型的標題）。 */
const CODE_TITLE = {
  'zh-Hant': {
    'ble.connect': '藍牙：連不上手機',
    'ble.services': '藍牙：讀不到手機的服務',
    'ble.subscribe': '藍牙：無法接收手機的資料',
    'ble.write': '藍牙：無法傳資料給手機',
    'ble.hello': '藍牙：手機沒有回應',
    'ble.adapter': '藍牙：找不到藍牙裝置',
    'sync.relay': '同步：連不上中繼伺服器',
    'sync.drive': '同步：Google Drive 讀寫失敗',
    'sync.auth': '同步：Google 登入失效',
    'transfer.drive': '傳送檔案：Google Drive 上傳或下載失敗',
    'transfer.lan': '傳送檔案：同一個網路傳送中斷',
    'transfer.ble': '傳送檔案：藍牙傳送中斷',
    'update.check': '更新：檢查新版本失敗',
    'update.install': '更新：安裝新版本失敗',
  },
  en: {
    'ble.connect': 'Bluetooth: can’t connect to the phone',
    'ble.services': 'Bluetooth: can’t read the phone’s services',
    'ble.subscribe': 'Bluetooth: can’t receive data from the phone',
    'ble.write': 'Bluetooth: can’t send data to the phone',
    'ble.hello': 'Bluetooth: the phone didn’t answer',
    'ble.adapter': 'Bluetooth: no Bluetooth adapter',
    'sync.relay': 'Sync: can’t reach the relay server',
    'sync.drive': 'Sync: Google Drive read or write failed',
    'sync.auth': 'Sync: Google sign-in expired',
    'transfer.drive': 'File transfer: Google Drive upload or download failed',
    'transfer.lan': 'File transfer: same-network transfer interrupted',
    'transfer.ble': 'File transfer: Bluetooth transfer interrupted',
    'update.check': 'Update: checking for a new version failed',
    'update.install': 'Update: installing the new version failed',
  },
};

/** 問題的標題，例如「Windows・藍牙：連不上手機」。代碼的前兩段對得上就用精確標題。 */
export function title(platform, kind, code, lang = 'zh-Hant') {
  const L = KIND_TITLE[lang] ? lang : 'zh-Hant';
  const prefix = code.split('.').slice(0, 2).join('.');
  const what = CODE_TITLE[L][code] ?? CODE_TITLE[L][prefix] ?? KIND_TITLE[L][kind] ?? code;
  return `${PLATFORM_NAME[L][platform] ?? platform}・${what}`;
}

/* ---------------- 寄信 ---------------- */

const enc = new TextEncoder();

function base64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** 標頭裡的非 ASCII 文字（RFC 2047）。 */
function word(s) {
  // eslint-disable-next-line no-control-regex
  return /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${base64(enc.encode(s))}?=`;
}

const headerSafe = (s) => String(s).replace(/[\r\n]+/g, ' ').trim();

/**
 * 組一封純文字信（Cloudflare 的 send_email 要原始 MIME）。
 * @param {{ from: string, fromName?: string, to: string, replyTo?: string, subject: string, text: string, id: string, date?: Date }} m
 */
export function mime({ from, fromName = 'CopyC', to, replyTo, subject, text, id, date = new Date() }) {
  const body = base64(enc.encode(text)).replace(/.{76}(?=.)/g, '$&\r\n');
  const domain = from.split('@')[1] ?? 'localhost';
  const lines = [
    `From: ${word(headerSafe(fromName))} <${headerSafe(from)}>`,
    `To: <${headerSafe(to)}>`,
    ...(replyTo ? [`Reply-To: <${headerSafe(replyTo)}>`] : []),
    `Subject: ${word(headerSafe(subject))}`,
    `Date: ${date.toUTCString()}`,
    `Message-ID: <${headerSafe(id)}@${domain}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    body,
    '',
  ];
  return lines.join('\r\n');
}

/** 單一報告的通知信內容。 */
export function reportMail(r, { id, adminUrl, isNew }) {
  const t = title(r.platform, r.kind, r.code);
  const subject = `[CopyC ${isNew ? '新問題' : '回報'}] ${t}（${r.version}）`;
  const logTail = r.log.split('\n').slice(-40).join('\n');
  const text = [
    t,
    '',
    `平台：${r.platform}　版本：${r.version}　系統：${r.os || '—'}`,
    `代碼：${r.kind} / ${r.code}`,
    `裝置：${r.device}`,
    `使用者 email：${r.email || '（匿名）'}`,
    '',
    '問題簡述：',
    r.description || '（沒有填）',
    '',
    '錯誤訊息：',
    r.message || '—',
    '',
    '日誌最後 40 行（完整內容在後台）：',
    logTail || '—',
    '',
    `後台：${adminUrl}#report-${id}`,
  ].join('\n');
  return { subject, text };
}

/** 一小時寄超過上限時，把沒寄的報告合成一封摘要。 */
export function digestMail(items, { adminUrl }) {
  const subject = `[CopyC 回報摘要] 另外 ${items.length} 則報告`;
  const text = [
    `這一小時的報告超過寄信上限，以下 ${items.length} 則沒有個別寄出，完整內容都在後台：`,
    '',
    ...items.map((i) => `・${title(i.platform, i.kind, i.code)}（${i.version}）${i.email ? `　${i.email}` : ''}`),
    '',
    `後台：${adminUrl}`,
  ].join('\n');
  return { subject, text };
}

/* ---------------- 頻率限制 ---------------- */

export const RATE = {
  perDevice: 20, // 同一台裝置每小時
  perIp: 60, // 同一個 IP 每小時
  mailPerHour: 30, // 每小時個別寄出的信；超過的合成摘要
};

/** 小時視窗：同一個小時內累加，跨小時歸零。回傳新的 { start, n } 與是否超過上限。 */
export function bump(prev, now, limit) {
  const hour = Math.floor(now / 3_600_000) * 3_600_000;
  const n = prev && prev.start === hour ? prev.n + 1 : 1;
  return { next: { start: hour, n }, over: n > limit };
}
