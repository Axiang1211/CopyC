// CopyC 帳號的共用小工具（不依賴 Cloudflare 執行環境，tests/accounts.test.mjs 直接測）：
// 簽發與驗證 CopyC 自己的 token、檢查 App 送來的欄位、Apple 登入完成後可以跳回去的網址。
//
// token 格式：v1.<base64url(JSON)>.<base64url(HMAC-SHA256)>，JSON 一定有 k（用途）與 exp（秒）。
// 用途：acc＝存取 token（1 小時）；st＝Apple 登入途中的狀態；lk＝「連結 Apple ID」的一次性票券。

const enc = new TextEncoder();
const dec = new TextDecoder();

export const ACCESS_TTL_S = 3600;
export const STATE_TTL_S = 600;
export const TICKET_TTL_S = 600;
/** Apple 登入完成後換 token 用的一次性代碼 */
export const CODE_TTL_MS = 5 * 60_000;
/** 新裝置請求加密金鑰，多久沒人核准就失效 */
export const KEY_REQUEST_TTL_MS = 15 * 60_000;
export const KEY_REQUESTS_MAX = 5;

export const PROVIDERS = ['google', 'apple'];
export const PLATFORMS = ['windows', 'macos', 'linux', 'android', 'ios', 'ipados'];
export const DEVICE = /^[0-9a-f]{16}$/;
/** X25519 公鑰（32 bytes 的標準 base64） */
export const PUB = /^[A-Za-z0-9+/]{43}=$/;
/** 金鑰指紋：SHA-256 前 8 bytes 的十六進位 */
export const KEY_ID = /^[0-9a-f]{16}$/;
/** 用 X25519 交換後加密的帳號金鑰（標準 base64，長度有上限） */
const SEALED = /^[A-Za-z0-9+/]{40,400}={0,2}$/;

export function b64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64url(s) {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

export function randomToken(bytes = 32) {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** 帳號 ID：a 開頭＋20 個十六進位字元。 */
export function newAccountId() {
  return `a${[...crypto.getRandomValues(new Uint8Array(10))].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

export async function sha256hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function hmacKey(secret) {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

/** 簽一個 token。payload 要有 k（用途）。 */
export async function signToken(secret, payload, ttlSeconds, now = Date.now()) {
  const body = b64url(enc.encode(JSON.stringify({ ...payload, exp: Math.floor(now / 1000) + ttlSeconds })));
  const mac = await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(`v1.${body}`));
  return `v1.${body}.${b64url(new Uint8Array(mac))}`;
}

/** 驗證 token：簽章、用途與期限都對才回傳內容，否則 null。 */
export async function verifyToken(secret, token, kind, now = Date.now()) {
  if (!secret || typeof token !== 'string' || token.length > 4096) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return null;
  let ok = false;
  try {
    ok = await crypto.subtle.verify('HMAC', await hmacKey(secret), fromB64url(parts[2]), enc.encode(`v1.${parts[1]}`));
  } catch {
    return null;
  }
  if (!ok) return null;
  let payload;
  try {
    payload = JSON.parse(dec.decode(fromB64url(parts[1])));
  } catch {
    return null;
  }
  if (payload?.k !== kind || typeof payload.exp !== 'number' || payload.exp * 1000 < now) return null;
  return payload;
}

/** 看起來是不是 CopyC 自己的 token（而不是 Google 的）。 */
export const isCopyCToken = (token) => typeof token === 'string' && token.startsWith('v1.');

/**
 * Apple 登入完成後可以跳回去的地方：電腦版的本機回呼（127.0.0.1 的隨機埠），或 Android 的 copyc://auth。
 * 其他網址一律拒絕，避免登入代碼被送到別人的網站。
 */
export function validReturn(ret) {
  if (typeof ret !== 'string' || ret.length > 100) return false;
  if (ret === 'copyc://auth') return true;
  const m = /^http:\/\/127\.0\.0\.1:(\d{2,5})\/[a-z]{0,16}$/.exec(ret);
  return Boolean(m) && Number(m[1]) >= 1024 && Number(m[1]) <= 65535;
}

/**
 * 新裝置請求金鑰時，兩台裝置上顯示的 6 位數驗證碼：由新裝置的公鑰算出。
 * 兩邊數字一樣，就代表核准的是這台裝置，而不是伺服器換進來的另一把公鑰。
 * App 端（Rust）用同樣的算法：SHA-256("copyc-key-request-v1:" + 公鑰 base64) 前 4 bytes 當整數 mod 1,000,000。
 */
export async function verificationCode(pub) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(`copyc-key-request-v1:${pub}`)));
  const n = ((digest[0] << 24) | (digest[1] << 16) | (digest[2] << 8) | digest[3]) >>> 0;
  return String(n % 1_000_000).padStart(6, '0');
}

const clip = (v, n) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, n) : '');

/** 裝置名稱（顯示在核准畫面上）。 */
export const deviceName = (v) => clip(v, 40) || 'CopyC';

/** 檢查新裝置的金鑰請求。 */
export function parseKeyRequest(body) {
  const device = String(body?.device ?? '');
  const pub = String(body?.pub ?? '');
  const platform = String(body?.platform ?? '');
  if (!DEVICE.test(device)) return { ok: false, error: 'bad_device' };
  if (!PUB.test(pub)) return { ok: false, error: 'bad_pub' };
  if (!PLATFORMS.includes(platform)) return { ok: false, error: 'bad_platform' };
  return { ok: true, request: { device, pub, platform, name: deviceName(body?.name) } };
}

/** 檢查核准內容：核准方的臨時公鑰、加密後的金鑰。 */
export function parseGrant(body) {
  const pub = String(body?.pub ?? '');
  const sealed = String(body?.sealed ?? '');
  const device = String(body?.device ?? '');
  if (!PUB.test(pub)) return { ok: false, error: 'bad_pub' };
  if (!SEALED.test(sealed)) return { ok: false, error: 'bad_sealed' };
  if (!DEVICE.test(device)) return { ok: false, error: 'bad_device' };
  return { ok: true, grant: { pub, sealed, device } };
}

/** Email 只用來在 App 裡顯示「用哪個帳號登入」。 */
export const cleanEmail = (v) => {
  const s = typeof v === 'string' ? v.trim() : '';
  return s.length <= 254 && /^[^\s@]+@[^\s@]+$/.test(s) ? s : '';
};

/* ---------------- 會員等級 ---------------- */

/**
 * 可以購買的項目（Apple、Google Play、Microsoft Store 用同一組商品代碼），值是美元標價（美分）。
 * 一次性贊助是消耗型商品；月付是自動續訂，每次續訂都算一筆。
 */
export const PRODUCTS = {
  'top.dreamsworld.copyc.tip.1': 99,
  'top.dreamsworld.copyc.tip.2': 199,
  'top.dreamsworld.copyc.tip.3': 299,
  'top.dreamsworld.copyc.tip.4': 499,
  'top.dreamsworld.copyc.monthly.1': 99,
  'top.dreamsworld.copyc.monthly.2': 199,
  'top.dreamsworld.copyc.monthly.3': 299,
};

/** 會員等級依「累計」消費（美元標價）：超過 2 美元 Plus、超過 10 美元 Pro、超過 50 美元 Max。 */
export const TIERS = [
  ['max', 5000],
  ['pro', 1000],
  ['plus', 200],
];

export function tierOf(spentCents) {
  return TIERS.find(([, min]) => spentCents > min)?.[0] ?? 'free';
}

/** 給 App 的帳號資料：不含任何 token 或第三方帳號的內部 ID。 */
export function accountView(acc, identities, spentCents = 0) {
  return {
    id: acc.id,
    keyId: acc.key_id || null,
    identities: identities.map((i) => ({ provider: i.provider, email: i.email || null })),
    tier: tierOf(spentCents),
    spentCents,
  };
}
