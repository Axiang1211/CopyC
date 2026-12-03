// Microsoft Store 的購買確認（Windows 版的會員支持）：
// - 伺服器用 Microsoft Entra 應用程式（Cloudflare 祕密 MS_STORE_TENANT_ID、MS_STORE_CLIENT_ID、
//   MS_STORE_CLIENT_SECRET）換 Azure AD token。
// - App 先向伺服器拿一張「收藏票」（audience …/b2b/keys/create/collections 的 token），交給 Windows 的
//   StoreContext.GetCustomerCollectionsIdAsync(票, CopyC 帳號 ID)，換到這個 Microsoft 帳號的「Store ID 金鑰」
//   （Microsoft 簽發，90 天有效，裡面記著 CopyC 帳號 ID）。
// - App 把金鑰交給伺服器；伺服器用它向 Microsoft Store 的收藏 API 查這個人買過的附加元件：
//   一次性的記一筆後「消耗」（之後可以再買）；訂閱依已付款的期數記錄。
// 附加元件的 inAppOfferToken 就是我們在 Partner Center 設定的產品 ID（top.dreamsworld.copyc.…）。

const TOKEN_URL = (tenant) => `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/token`;
const COLLECTIONS = 'https://collections.mp.microsoft.com/v8.0/collections';
const RECURRENCES = 'https://purchase.mp.microsoft.com/v8.0/b2b/recurrences/query';
export const AUD_SERVICE = 'https://onestore.microsoft.com';
export const AUD_COLLECTIONS = 'https://onestore.microsoft.com/b2b/keys/create/collections';
export const AUD_PURCHASE = 'https://onestore.microsoft.com/b2b/keys/create/purchase';
const USER_ID_CLAIM = 'http://schemas.microsoft.com/marketplace/2015/08/claims/key/userId';
const MONTH_MS = 30.436875 * 86_400_000;

const cache = new Map();

/** Entra 應用程式的設定；沒設定回傳 null。 */
export function msConfig(env) {
  const tenant = String(env.MS_STORE_TENANT_ID ?? '').trim();
  const id = String(env.MS_STORE_CLIENT_ID ?? '').trim();
  const secret = String(env.MS_STORE_CLIENT_SECRET ?? '').trim();
  return tenant && id && secret ? { tenant, id, secret } : null;
}

/** 換一張指定 audience 的 Azure AD token（快取到快過期）。 */
export async function msToken(cfg, resource, fetchImpl = fetch, now = Date.now()) {
  const key = `${cfg.tenant}|${cfg.id}|${resource}`;
  const hit = cache.get(key);
  if (hit && now < hit.until) return hit.token;
  const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: cfg.id, client_secret: cfg.secret, resource });
  const res = await fetchImpl(TOKEN_URL(cfg.tenant), { method: 'POST', body });
  if (!res.ok) {
    let reason = '';
    try {
      reason = String((await res.json())?.error ?? '');
    } catch {}
    throw new Error(`ms token ${res.status} ${reason}`.trim());
  }
  const data = await res.json();
  const ttl = Number(data.expires_in ?? 3600);
  cache.set(key, { token: data.access_token, until: now + (ttl - 120) * 1000 });
  return data.access_token;
}

export function resetMsCache() {
  cache.clear();
}

function b64urlDecode(s) {
  const pad = s.replace(/-/g, '+').replace(/_/g, '/');
  return atob(pad + '='.repeat((4 - (pad.length % 4)) % 4));
}

/** Store ID 金鑰裡記的 CopyC 帳號 ID（不驗證簽章：金鑰交給 Microsoft 的 API 時由 Microsoft 驗證）。 */
export function keyUserId(storeIdKey) {
  try {
    const payload = JSON.parse(b64urlDecode(String(storeIdKey).split('.')[1] ?? ''));
    return String(payload[USER_ID_CLAIM] ?? '');
  } catch {
    return '';
  }
}

const beneficiary = (key, account) => ({ identitytype: 'b2b', identityValue: key, localTicketReference: account });

/** 查這個人買過的 CopyC 附加元件（一次性與訂閱）。 */
export async function queryCollections(token, key, account, fetchImpl = fetch) {
  const items = [];
  let continuationToken;
  for (let page = 0; page < 10; page += 1) {
    const res = await fetchImpl(`${COLLECTIONS}/query`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        beneficiaries: [beneficiary(key, account)],
        productTypes: ['Durable', 'UnmanagedConsumable'],
        validityType: 'All',
        ...(continuationToken ? { continuationToken } : {}),
      }),
    });
    if (res.status === 400 || res.status === 401 || res.status === 403) return { ok: false, status: res.status };
    if (!res.ok) throw new Error(`ms collections ${res.status}`);
    const data = await res.json();
    items.push(...(data.items ?? []));
    continuationToken = data.continuationToken;
    if (!continuationToken) break;
  }
  return { ok: true, items };
}

/** 消耗一筆一次性購買（之後可以再買）。 */
export async function consumeItem(token, key, account, item, fetchImpl = fetch) {
  const res = await fetchImpl(`${COLLECTIONS}/consume`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      beneficiary: beneficiary(key, account),
      itemId: item.itemId,
      productId: item.productId,
      trackingId: crypto.randomUUID(),
    }),
  });
  return res.ok;
}

/**
 * 把收藏裡的項目換成要記錄的購買：一次性的每筆一次；訂閱依開始到「已付到」的期數，每期一筆。
 * 回傳 [{ tx, product, at, consume, revoked }]。
 */
export function purchasesFrom(items, products, now = Date.now()) {
  const out = [];
  for (const it of items) {
    const product = String(it.inAppOfferToken ?? '');
    if (!products[product]) continue;
    const revoked = String(it.status ?? '').toLowerCase() === 'revoked';
    if (String(it.productType ?? '').toLowerCase() === 'unmanagedconsumable') {
      const tx = `c:${it.transactionId || it.orderId || it.itemId}`;
      out.push({ tx, product, at: Date.parse(it.acquiredDate ?? '') || now, consume: !revoked, revoked, item: it });
      continue;
    }
    if (!product.includes('.monthly.')) continue;
    const start = Date.parse(it.startDate ?? it.acquiredDate ?? '');
    const end = Date.parse(it.endDate ?? '');
    if (!start || !end || end <= start) continue;
    const periods = Math.min(120, Math.max(1, Math.round((Math.min(end, now + MONTH_MS) - start) / MONTH_MS)));
    for (let k = 1; k <= periods; k += 1) {
      out.push({ tx: `s:${it.itemId}:${k}`, product, at: Math.round(start + (k - 1) * MONTH_MS), consume: false, revoked, item: it });
    }
  }
  return out;
}

/** 這個人的訂閱狀態（有沒有取消自動續訂）。用購買用的 Store ID 金鑰查；查不到回傳 []。 */
export async function queryRecurrences(token, purchaseKey, fetchImpl = fetch) {
  const res = await fetchImpl(RECURRENCES, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ b2bKey: purchaseKey }),
  });
  if (!res.ok) return [];
  const data = await res.json();
  return data.items ?? [];
}

/**
 * 目前有效的訂閱（給 App 顯示「你已選擇」）：未過期、未撤銷。
 * recurrences 有資料時一併回傳 autoRenew（false＝已取消，這一期結束後停止）。
 */
export function activeSubscription(items, now = Date.now(), recurrences = []) {
  for (const it of items) {
    const product = String(it.inAppOfferToken ?? '');
    if (!product.includes('.monthly.')) continue;
    const end = Date.parse(it.endDate ?? '');
    if (String(it.status ?? '').toLowerCase() === 'revoked' || !end || end <= now) continue;
    const rec = recurrences.find((r) => r.productId === it.productId && String(r.recurrenceState ?? '').toLowerCase() !== 'none');
    return { productId: product, endsAt: end, autoRenew: rec ? rec.autoRenew !== false : true };
  }
  return null;
}
