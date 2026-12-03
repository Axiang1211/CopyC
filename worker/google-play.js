// Google Play 的購買確認（Android 版的會員支持）：
// - 用服務帳戶（Cloudflare 祕密 GOOGLE_PLAY_SERVICE_ACCOUNT，JSON 全文）向 Google 換 access token，
//   呼叫 Google Play Developer API 確認購買是真的、屬於這個帳號（obfuscatedExternalAccountId＝CopyC 帳號 ID）。
// - 一次性商品確認後由伺服器「消耗」（之後可以再買）；訂閱確認後由伺服器「確認收到」（acknowledge）。
// - 續訂、退款由 Google 的即時通知（Pub/Sub 推送）告訴我們，再向 API 查一次為準。

import { b64url } from './account-core.js';

export const PACKAGE = 'top.dreamsworld.copyc';
const API = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
const enc = new TextEncoder();

let cached = { token: '', until: 0, email: '' };

/** 服務帳戶的 JSON（只取需要的欄位）；沒設定或格式不對回傳 null。 */
export function serviceAccount(env) {
  try {
    const sa = JSON.parse(String(env.GOOGLE_PLAY_SERVICE_ACCOUNT ?? ''));
    return sa.client_email && sa.private_key ? { email: sa.client_email, key: sa.private_key } : null;
  } catch {
    return null;
  }
}

function pemToPkcs8(pem) {
  const b64 = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

/** 服務帳戶換 access token（快取到快過期）。 */
export async function accessToken(sa, fetchImpl = fetch, now = Date.now()) {
  if (cached.token && cached.email === sa.email && now < cached.until) return cached.token;
  const iat = Math.floor(now / 1000);
  const head = b64url(enc.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claims = b64url(enc.encode(JSON.stringify({ iss: sa.email, scope: SCOPE, aud: TOKEN_URL, iat, exp: iat + 3600 })));
  const key = await crypto.subtle.importKey('pkcs8', pemToPkcs8(sa.key), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(`${head}.${claims}`)));
  const body = new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${claims}.${b64url(sig)}` });
  const res = await fetchImpl(TOKEN_URL, { method: 'POST', body });
  if (!res.ok) throw new Error(`google token ${res.status}`);
  const data = await res.json();
  cached = { token: data.access_token, until: now + (Number(data.expires_in ?? 3600) - 120) * 1000, email: sa.email };
  return cached.token;
}

export function resetTokenCache() {
  cached = { token: '', until: 0, email: '' };
}

async function call(token, path, method = 'GET', fetchImpl = fetch) {
  const res = await fetchImpl(`${API}/${PACKAGE}/${path}`, { method, headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 404 || res.status === 410 || res.status === 400) return { ok: false, gone: true };
  if (!res.ok) throw new Error(`play api ${res.status}`);
  const text = await res.text();
  return { ok: true, data: text ? JSON.parse(text) : {} };
}

/**
 * 檢查服務帳戶能不能呼叫 Play API（用一個假的購買憑證查詢）：
 * 有權限時 Google 回 400／404（憑證無效）；權限還沒生效時回 401／403。只回傳狀態碼與 Google 的錯誤原因。
 */
export async function probe(token, fetchImpl = fetch) {
  const res = await fetchImpl(`${API}/${PACKAGE}/purchases/products/top.dreamsworld.copyc.tip.1/tokens/copyc-probe`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  let reason = '';
  try {
    const body = await res.json();
    reason = String(body?.error?.errors?.[0]?.reason ?? body?.error?.status ?? '');
  } catch {}
  return { status: res.status, ok: res.status === 400 || res.status === 404 || res.status === 410, reason };
}

/**
 * 確認一筆一次性購買。回傳 { ok, orderId, account, at } 或 { ok: false, error }。
 * 只接受「已付款」（purchaseState 0）的購買。
 */
export async function verifyProduct(token, productId, purchaseToken, fetchImpl = fetch) {
  const r = await call(token, `purchases/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}`, 'GET', fetchImpl);
  if (!r.ok) return { ok: false, error: 'not_found' };
  const p = r.data;
  if (p.purchaseState !== 0) return { ok: false, error: p.purchaseState === 2 ? 'pending' : 'not_paid' };
  return {
    ok: true,
    orderId: String(p.orderId ?? ''),
    account: String(p.obfuscatedExternalAccountId ?? ''),
    at: Number(p.purchaseTimeMillis ?? Date.now()),
    consumed: p.consumptionState === 1,
  };
}

/** 消耗一次性商品（之後可以再買）。 */
export async function consume(token, productId, purchaseToken, fetchImpl = fetch) {
  await call(token, `purchases/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}:consume`, 'POST', fetchImpl);
}

/**
 * 確認一個訂閱：目前最新一期的訂單。回傳 { ok, productId, orderId, account, at, acknowledged, active } 或 { ok: false }。
 */
export async function verifySubscription(token, purchaseToken, fetchImpl = fetch) {
  const r = await call(token, `purchases/subscriptionsv2/tokens/${encodeURIComponent(purchaseToken)}`, 'GET', fetchImpl);
  if (!r.ok) return { ok: false, error: 'not_found' };
  const s = r.data;
  const item = s.lineItems?.[0];
  const paidStates = ['SUBSCRIPTION_STATE_ACTIVE', 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD', 'SUBSCRIPTION_STATE_CANCELED', 'SUBSCRIPTION_STATE_EXPIRED'];
  if (!item?.productId || !s.latestOrderId) return { ok: false, error: 'not_paid' };
  if (!paidStates.includes(s.subscriptionState)) return { ok: false, error: s.subscriptionState === 'SUBSCRIPTION_STATE_PENDING' ? 'pending' : 'not_paid' };
  return {
    ok: true,
    productId: item.productId,
    orderId: String(s.latestOrderId),
    account: String(s.externalAccountIdentifiers?.obfuscatedExternalAccountId ?? ''),
    at: Date.parse(s.startTime ?? '') || Date.now(),
    acknowledged: s.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
  };
}

/** 確認收到訂閱（不確認的話，Google 會在 3 天後自動退款）。 */
export async function acknowledgeSubscription(token, productId, purchaseToken, fetchImpl = fetch) {
  await call(token, `purchases/subscriptions/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}:acknowledge`, 'POST', fetchImpl);
}

/**
 * 即時開發人員通知（Pub/Sub 推送的內容）。回傳 { kind: 'subscription' | 'voided' | 'test' | 'other', token, productId, orderId }。
 */
export function parseNotification(body) {
  try {
    const data = JSON.parse(atob(String(body?.message?.data ?? '')));
    if (data.packageName && data.packageName !== PACKAGE) return { kind: 'other' };
    if (data.testNotification) return { kind: 'test' };
    if (data.subscriptionNotification) {
      return { kind: 'subscription', token: String(data.subscriptionNotification.purchaseToken ?? ''), type: Number(data.subscriptionNotification.notificationType) };
    }
    if (data.voidedPurchaseNotification) {
      return { kind: 'voided', token: String(data.voidedPurchaseNotification.purchaseToken ?? ''), orderId: String(data.voidedPurchaseNotification.orderId ?? '') };
    }
    return { kind: 'other' };
  } catch {
    return { kind: 'bad' };
  }
}
