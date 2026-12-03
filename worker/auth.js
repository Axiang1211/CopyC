// CopyC 帳號的 HTTP 介面（App 呼叫）：
//
//   GET  /api/auth/config          開放了哪些登入方式
//   POST /api/auth/google          用 Google 登入（電腦版 id_token、Android access token）
//   POST /api/auth/apple           用 Apple 登入（iPhone / iPad / Mac App Store 的原生登入）
//   GET  /auth/apple/start         用 Apple 登入（網頁流程：電腦版、Android；也用來「連結 Apple ID」）
//   POST /auth/apple/callback      Apple 送回來的結果，轉給 App 一次性代碼
//   POST /api/auth/exchange        一次性代碼換 token
//   POST /api/auth/refresh         長效 token 換新的存取 token
//   POST /api/auth/signout         登出這台裝置
//   GET  /api/account              帳號資料（綁了哪些登入方式、金鑰指紋）
//   POST /api/account/link/google  綁定 Google
//   POST /api/account/link-ticket  綁定 Apple 前先拿一張票，再走網頁流程
//   POST /api/account/unlink       解除綁定（至少要留一個）
//   POST /api/account/key          記錄金鑰指紋
//   GET/POST /api/account/key-requests[/<id>]  新裝置請求金鑰、已登入的裝置核准
//   POST /api/account/purchase     App 買完後送來購買憑證：向商店確認後記錄，回傳新的會員等級
//   POST /api/account/store/microsoft/tickets  Windows 版：拿換 Store ID 金鑰用的票（Azure AD token）
//   POST /api/store/google         Google Play 的即時通知（續訂、退款），由 Google Pub/Sub 推送
//   GET  /api/store/{google,microsoft}/status  設定檢查（不含祕密）
//   DELETE /api/account            刪除帳號
//
// 需要的設定（Cloudflare 主控台）：SESSION_SECRET（祕密，隨機長字串）；Apple 登入另外要
// APPLE_SERVICES_ID、APPLE_TEAM_ID、APPLE_KEY_ID、APPLE_PRIVATE_KEY（見 docs/accounts.md）。

import {
  ACCESS_TTL_S,
  DEVICE,
  KEY_ID,
  PRODUCTS,
  PROVIDERS,
  STATE_TTL_S,
  TICKET_TTL_S,
  accountView,
  cleanEmail,
  parseGrant,
  parseKeyRequest,
  randomToken,
  sha256hex,
  signToken,
  validReturn,
  verificationCode,
  verifyToken,
} from './account-core.js';
import { AUTHORIZE_URL, appleConfig, appleKeys, exchangeCode, revoke, verifyAppleToken } from './apple.js';
import { googleKeys, idTokenInfo } from './google-jwt.js';
import { acknowledgeSubscription, accessToken as playToken, consume, parseNotification, probe, serviceAccount, verifyProduct, verifySubscription } from './google-play.js';
import { accessTokenInfo, isJwt } from './google-access.js';
import { AUD_COLLECTIONS, AUD_PURCHASE, AUD_SERVICE, activeSubscription, consumeItem, keyUserId, msConfig, msToken, purchasesFrom, queryCollections, queryRecurrences } from './ms-store.js';

const HOUR = 3_600_000;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });

const accounts = (env) => env.ACCOUNTS.get(env.ACCOUNTS.idFromName('global'));

/** 通知同一個帳號、已連上即時同步的新版 App（例如有新裝置請求金鑰）。 */
async function notifyRoom(env, room, message) {
  if (!env.RELAY || !room) return;
  try {
    await env.RELAY.get(env.RELAY.idFromName(room)).notify(JSON.stringify(message));
  } catch {}
}

async function ipKey(request) {
  const ip = request.headers.get('CF-Connecting-IP') ?? '';
  return ip ? `rl:ip:${(await sha256hex(`copyc-ip-1:${ip}`)).slice(0, 24)}` : '';
}

async function readJson(request) {
  if (Number(request.headers.get('Content-Length') ?? 0) > 16_384) return null;
  try {
    const text = await request.text();
    return text.length > 16_384 ? null : JSON.parse(text);
  } catch {
    return null;
  }
}

/** Google 的 token：電腦版送 id_token，Android 送 access token。成功回傳 { sub, email }。 */
async function verifyGoogle(env, token) {
  if (typeof token !== 'string' || !token) return null;
  return isJwt(token)
    ? idTokenInfo(token, { audience: env.GOOGLE_CLIENT_ID, keys: await googleKeys() })
    : accessTokenInfo(token, { audience: env.GOOGLE_CLIENT_ID_ANDROID });
}

/** 簽發這台裝置的 token，回傳給 App。 */
async function issue(env, db, accountId, device) {
  const view = await db.view(accountId);
  if (!view) return json({ error: 'no_account' }, 401);
  const refresh = await db.newSession(accountId, device);
  const access = await signToken(env.SESSION_SECRET, { k: 'acc', a: accountId, r: view.acc.room, d: device }, ACCESS_TTL_S);
  return json({ access, refresh, expiresIn: ACCESS_TTL_S, account: accountView(view.acc, view.identities, view.spent) });
}

/** 存取 token（Authorization: Bearer）→ { a: 帳號, r: 房間, d: 裝置 }。 */
async function bearer(request, env) {
  const auth = request.headers.get('Authorization') ?? '';
  return auth.startsWith('Bearer ') ? verifyToken(env.SESSION_SECRET, auth.slice(7), 'acc') : null;
}

export async function accountApi(request, env, path) {
  if (!env.ACCOUNTS || !env.SESSION_SECRET) return json({ error: 'not_configured' }, 503);
  const db = accounts(env);
  const ip = await ipKey(request);
  // 同一個 IP（例如公司或學校）可能有很多台裝置；等待核准時每台每幾秒查一次
  if (ip && (await db.limited(ip, 600, HOUR))) return json({ error: 'rate' }, 429);

  /* ---------- 登入 ---------- */
  // 伺服器開放了哪些登入方式（App 決定要不要打開 Apple 登入的網頁）
  if (path === '/api/auth/config' && request.method === 'GET') return json({ accounts: true, apple: Boolean(appleConfig(env)) });
  if (path.startsWith('/api/auth/')) {
    if (request.method !== 'POST') return json({ error: 'method' }, 405);
    const body = await readJson(request);
    if (!body) return json({ error: 'bad_json' }, 400);
    const action = path.slice('/api/auth/'.length);
    if (action === 'refresh') {
      const s = await db.useSession(body.refresh);
      if (!s) return json({ error: 'signed_out' }, 401);
      const view = await db.view(s.account);
      const access = await signToken(env.SESSION_SECRET, { k: 'acc', a: s.account, r: s.room, d: s.device }, ACCESS_TTL_S);
      return json({ access, expiresIn: ACCESS_TTL_S, account: accountView(view.acc, view.identities, view.spent) });
    }
    if (action === 'signout') {
      await db.dropSession(body.refresh);
      return json({ ok: true });
    }
    const device = String(body.device ?? '');
    if (!DEVICE.test(device)) return json({ error: 'bad_device' }, 400);
    if (action === 'google') {
      let who;
      try {
        who = await verifyGoogle(env, body.token);
      } catch {
        return json({ error: 'upstream' }, 502);
      }
      if (!who) return json({ error: 'bad_token' }, 401);
      const { id } = await db.signIn('google', who.sub, cleanEmail(who.email));
      return issue(env, db, id, device);
    }
    if (action === 'apple') {
      const cfg = appleConfig(env);
      if (!cfg) return json({ error: 'not_configured' }, 503);
      const nonce = typeof body.nonce === 'string' ? body.nonce : '';
      let who;
      try {
        who = await verifyAppleToken(body.identityToken, {
          audience: cfg.bundleIds,
          keys: await appleKeys(),
          // iOS／macOS 原生登入送的是 SHA-256(nonce)
          nonce: nonce ? [await sha256hex(nonce), nonce] : undefined,
        });
      } catch {
        return json({ error: 'upstream' }, 502);
      }
      if (!who || !nonce) return json({ error: 'bad_token' }, 401);
      const { id } = await db.signIn('apple', who.sub, cleanEmail(who.email));
      const refresh = await exchangeCode(cfg, cfg.bundleIds[0], body.authorizationCode, '');
      if (refresh) await db.setAppleRefresh(who.sub, `${cfg.bundleIds[0]} ${refresh}`);
      return issue(env, db, id, device);
    }
    if (action === 'exchange') {
      const account = await db.takeCode(body.code);
      if (!account) return json({ error: 'bad_code' }, 401);
      return issue(env, db, account, device);
    }
    return json({ error: 'not_found' }, 404);
  }

  /* ---------- 帳號（要登入） ---------- */
  const me = await bearer(request, env);
  if (!me) return json({ error: 'unauthorized' }, 401);
  const view = await db.view(me.a);
  if (!view) return json({ error: 'no_account' }, 401);
  const action = path.slice('/api/account'.length);

  if (action === '' && request.method === 'GET') return json({ account: accountView(view.acc, view.identities, view.spent) });
  if (action === '' && request.method === 'DELETE') {
    const gone = await db.deleteAccount(me.a);
    const cfg = appleConfig(env);
    for (const entry of gone?.apple ?? []) {
      const [clientId, token] = entry.split(' ');
      await revoke(cfg, clientId, token);
    }
    if (env.RELAY && gone?.room) {
      try {
        await env.RELAY.get(env.RELAY.idFromName(gone.room)).closeAll();
      } catch {}
    }
    return json({ ok: true });
  }
  if (request.method === 'GET' && action === '/key-requests') {
    return json({ requests: await db.pendingKeyRequests(me.a) });
  }
  if (request.method === 'GET' && action.startsWith('/key-requests/')) {
    const r = await db.keyRequest(me.a, action.slice('/key-requests/'.length));
    return r ? json(r) : json({ error: 'not_found' }, 404);
  }
  if (request.method !== 'POST') return json({ error: 'method' }, 405);
  const body = (await readJson(request)) ?? {};

  if (action === '/link/google') {
    let who;
    try {
      who = await verifyGoogle(env, body.token);
    } catch {
      return json({ error: 'upstream' }, 502);
    }
    if (!who) return json({ error: 'bad_token' }, 401);
    const result = await db.link(me.a, 'google', who.sub, cleanEmail(who.email));
    if (result !== 'ok' && result !== 'already') return json({ error: result }, 409);
    const next = await db.view(me.a);
    return json({ account: accountView(next.acc, next.identities, next.spent) });
  }
  if (action === '/purchase') {
    if (await db.limited(`rl:buy:${me.a}`, 60, HOUR)) return json({ error: 'rate' }, 429);
    const result = body.store === 'microsoft' ? await syncMicrosoft(env, db, me.a, body) : await recordStorePurchase(env, db, me.a, body);
    if (!result.ok) return json({ error: result.error }, result.status ?? 409);
    const next = await db.view(me.a);
    return json({ account: accountView(next.acc, next.identities, next.spent), ...(result.subscription !== undefined ? { subscription: result.subscription } : {}) });
  }
  if (action === '/store/microsoft/tickets') {
    const cfg = msConfig(env);
    if (!cfg) return json({ error: 'not_configured' }, 503);
    if (await db.limited(`rl:msticket:${me.a}`, 60, HOUR)) return json({ error: 'rate' }, 429);
    try {
      const [collections, purchase] = await Promise.all([msToken(cfg, AUD_COLLECTIONS), msToken(cfg, AUD_PURCHASE)]);
      return json({ collections, purchase, user: me.a });
    } catch {
      return json({ error: 'upstream' }, 502);
    }
  }
  if (action === '/link-ticket') {
    return json({ ticket: await signToken(env.SESSION_SECRET, { k: 'lk', a: me.a }, TICKET_TTL_S) });
  }
  if (action === '/unlink') {
    const provider = String(body.provider ?? '');
    if (!PROVIDERS.includes(provider)) return json({ error: 'bad_provider' }, 400);
    const result = await db.unlink(me.a, provider);
    if (result !== 'ok') return json({ error: result }, 409);
    const next = await db.view(me.a);
    return json({ account: accountView(next.acc, next.identities, next.spent) });
  }
  if (action === '/key') {
    const keyId = String(body.keyId ?? '');
    if (!KEY_ID.test(keyId)) return json({ error: 'bad_key' }, 400);
    const result = await db.setKey(me.a, keyId, body.force === true);
    if (result.ok && result.keyId !== view.acc.key_id) await notifyRoom(env, me.r, { t: 'key' });
    return json(result, result.ok ? 200 : 409);
  }
  if (action === '/key-requests') {
    if (await db.limited(`rl:kr:${me.a}`, 20, HOUR)) return json({ error: 'rate' }, 429);
    const parsed = parseKeyRequest(body);
    if (!parsed.ok) return json({ error: parsed.error }, 400);
    const result = await db.addKeyRequest(me.a, parsed.request);
    if (!result.ok) return json({ error: result.error }, 429);
    await notifyRoom(env, me.r, { t: 'keyreq' });
    return json({ id: result.id, code: await verificationCode(parsed.request.pub) });
  }
  if (action.startsWith('/key-requests/')) {
    const id = action.slice('/key-requests/'.length);
    let grant = null;
    if (body.action === 'grant') {
      const parsed = parseGrant(body);
      if (!parsed.ok) return json({ error: parsed.error }, 400);
      grant = parsed.grant;
    } else if (body.action !== 'deny') {
      return json({ error: 'bad_action' }, 400);
    }
    const ok = await db.answerKeyRequest(me.a, id, grant);
    if (ok) await notifyRoom(env, me.r, { t: 'keyreq' });
    return ok ? json({ ok: true }) : json({ error: 'not_found' }, 404);
  }
  return json({ error: 'not_found' }, 404);
}

/* ---------------- 用 Apple 登入：網頁流程 ---------------- */

const PAGE_TEXT = {
  zh: { done: '登入完成，請回到 CopyC。', fail: '登入沒有完成，請回到 CopyC 再試一次。', back: '回到 CopyC', off: '用 Apple 登入尚未開放。' },
  en: { done: 'Signed in. Please return to CopyC.', fail: 'Sign-in didn’t finish. Go back to CopyC and try again.', back: 'Back to CopyC', off: 'Sign in with Apple isn’t available yet.' },
};

const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** 一個小頁面：自動跳回 App（電腦版的本機回呼或 Android 的 copyc://auth），也有按鈕可以按。 */
function page(request, kind, target) {
  const lang = /^zh/i.test(request.headers.get('Accept-Language') ?? '') ? 'zh' : 'en';
  const t = PAGE_TEXT[lang];
  const link = target ? `<p><a id="go" href="${escapeHtml(target)}">${t.back}</a></p>` : '';
  const go = target ? `<meta http-equiv="refresh" content="0;url=${escapeHtml(target)}">` : '';
  const body = `<!doctype html><html lang="${lang === 'zh' ? 'zh-Hant' : 'en'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${go}<title>CopyC</title><style>body{font:16px/1.6 -apple-system,system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0;background:#f6f3ee;color:#2b211b}main{text-align:center;padding:24px}a{display:inline-block;margin-top:8px;padding:10px 22px;border-radius:999px;background:#1f9d6b;color:#fff;text-decoration:none;font-weight:700}</style></head><body><main><p>${t[kind]}</p>${link}</main></body></html>`;
  return new Response(body, {
    status: kind === 'done' ? 200 : 400,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
      'Referrer-Policy': 'no-referrer',
      'X-Robots-Tag': 'noindex',
    },
  });
}

const withParams = (ret, params) => `${ret}?${new URLSearchParams(params)}`;

export async function appleWeb(request, env, path) {
  const cfg = appleConfig(env);
  if (!cfg || !env.ACCOUNTS || !env.SESSION_SECRET) return page(request, 'off');
  const url = new URL(request.url);

  if (path === '/auth/apple/start' && request.method === 'GET') {
    const ret = url.searchParams.get('ret') ?? '';
    const appState = url.searchParams.get('s') ?? '';
    if (!validReturn(ret) || !/^[A-Za-z0-9_-]{8,64}$/.test(appState)) return page(request, 'fail');
    let link = null;
    const ticket = url.searchParams.get('ticket');
    if (ticket) {
      link = (await verifyToken(env.SESSION_SECRET, ticket, 'lk'))?.a ?? null;
      if (!link) return page(request, 'fail', withParams(ret, { error: 'expired', state: appState }));
    }
    const nonce = randomToken(16);
    const state = await signToken(env.SESSION_SECRET, { k: 'st', ret, s: appState, n: nonce, l: link }, STATE_TTL_S);
    const target = new URL(AUTHORIZE_URL);
    target.search = new URLSearchParams({
      client_id: cfg.servicesId,
      redirect_uri: cfg.redirect,
      response_type: 'code id_token',
      response_mode: 'form_post',
      scope: 'email',
      state,
      nonce,
    }).toString();
    return Response.redirect(target.toString(), 302);
  }

  if (path === '/auth/apple/callback' && request.method === 'POST') {
    let form;
    try {
      form = await request.formData();
    } catch {
      return page(request, 'fail');
    }
    const st = await verifyToken(env.SESSION_SECRET, String(form.get('state') ?? ''), 'st');
    if (!st || !validReturn(st.ret)) return page(request, 'fail');
    const back = (params) => page(request, params.code ? 'done' : 'fail', withParams(st.ret, { ...params, state: st.s }));
    if (form.get('error')) return back({ error: 'cancelled' });
    let who;
    try {
      who = await verifyAppleToken(String(form.get('id_token') ?? ''), { audience: [cfg.servicesId], keys: await appleKeys(), nonce: [st.n] });
    } catch {
      return back({ error: 'upstream' });
    }
    if (!who) return back({ error: 'bad_token' });
    const db = accounts(env);
    const email = cleanEmail(who.email);
    let account;
    if (st.l) {
      const result = await db.link(st.l, 'apple', who.sub, email);
      if (result !== 'ok' && result !== 'already') return back({ error: result });
      account = st.l;
    } else {
      account = (await db.signIn('apple', who.sub, email)).id;
    }
    const refresh = await exchangeCode(cfg, cfg.servicesId, String(form.get('code') ?? ''), cfg.redirect);
    if (refresh) await db.setAppleRefresh(who.sub, `${cfg.servicesId} ${refresh}`);
    return back({ code: await db.newCode(account) });
  }
  return new Response('Not found', { status: 404 });
}

/* ---------------- 商店購買 ---------------- */

const isSubscription = (product) => product.includes('.monthly.');

/**
 * App 送來的購買憑證：向商店確認、記錄、消耗／確認收到。回傳 { ok } 或 { ok: false, error, status }。
 * 目前支援 Google Play；Apple、Microsoft Store 之後加。
 */
async function recordStorePurchase(env, db, account, body) {
  const store = String(body.store ?? '');
  const product = String(body.productId ?? '');
  const token = String(body.token ?? '');
  if (store !== 'google') return { ok: false, error: 'bad_store', status: 400 };
  if (!PRODUCTS[product] || !token || token.length > 4096) return { ok: false, error: 'bad_purchase', status: 400 };
  const sa = serviceAccount(env);
  if (!sa) return { ok: false, error: 'not_configured', status: 503 };
  let access;
  try {
    access = await playToken(sa);
  } catch {
    return { ok: false, error: 'upstream', status: 502 };
  }
  try {
    if (isSubscription(product)) {
      const v = await verifySubscription(access, token);
      if (!v.ok) return { ok: false, error: v.error };
      if (v.productId !== product) return { ok: false, error: 'bad_purchase', status: 400 };
      // 購買時 App 會把 CopyC 帳號 ID 交給 Google；不一樣就是別人的購買
      if (v.account && v.account !== account) return { ok: false, error: 'other_account' };
      const owner = await db.tokenOwner('google', token);
      if (owner && owner.account !== account) return { ok: false, error: 'other_account' };
      const r = await db.recordPurchase(account, { store: 'google', tx: v.orderId, product, at: v.at });
      if (r === 'other_account') return { ok: false, error: 'other_account' };
      await db.rememberToken('google', token, account, product);
      if (!v.acknowledged) await acknowledgeSubscription(access, product, token);
      return { ok: true };
    }
    const v = await verifyProduct(access, product, token);
    if (!v.ok) return { ok: false, error: v.error };
    if (v.account && v.account !== account) return { ok: false, error: 'other_account' };
    const tx = v.orderId || `token:${(await sha256hex(token)).slice(0, 32)}`;
    const r = await db.recordPurchase(account, { store: 'google', tx, product, at: v.at });
    if (r === 'other_account') return { ok: false, error: 'other_account' };
    if (!v.consumed) await consume(access, product, token);
    return { ok: true };
  } catch {
    return { ok: false, error: 'upstream', status: 502 };
  }
}

/**
 * 設定檢查（不含任何祕密）：服務帳戶有沒有設定、能不能換到 token、Play API 的權限生效了沒。
 * GET /api/store/google/status
 */
export async function playStatus(request, env) {
  if (!env.ACCOUNTS) return json({ error: 'not_configured' }, 503);
  const ip = request.headers.get('CF-Connecting-IP') ?? '';
  if (await accounts(env).limited(`rl:playstatus:${ip}`, 30, HOUR)) return json({ error: 'rate' }, 429);
  const sa = serviceAccount(env);
  if (!sa) return json({ serviceAccount: false });
  let access;
  try {
    access = await playToken(sa);
  } catch (e) {
    return json({ serviceAccount: true, token: false, detail: String(e?.message ?? '') });
  }
  try {
    const p = await probe(access);
    return json({ serviceAccount: true, token: true, playApi: p.ok, status: p.status, reason: p.reason });
  } catch {
    return json({ serviceAccount: true, token: true, playApi: false, status: 0 });
  }
}

/**
 * Windows 版：用 App 交來的 Store ID 金鑰查這個人在 Microsoft Store 買過的附加元件，全部對帳一次
 * （新的一次性購買記錄並消耗、訂閱依已付款期數記錄、撤銷的扣掉）。回傳 { ok, subscription }。
 */
async function syncMicrosoft(env, db, account, body) {
  const cfg = msConfig(env);
  if (!cfg) return { ok: false, error: 'not_configured', status: 503 };
  const key = String(body.key ?? '');
  if (!key || key.length > 8192) return { ok: false, error: 'bad_purchase', status: 400 };
  // 金鑰是用 CopyC 帳號 ID 換的：不一樣就是別的帳號的金鑰
  if (keyUserId(key) !== account) return { ok: false, error: 'other_account' };
  let token;
  try {
    token = await msToken(cfg, AUD_SERVICE);
  } catch {
    return { ok: false, error: 'upstream', status: 502 };
  }
  try {
    const q = await queryCollections(token, key, account);
    if (!q.ok) return { ok: false, error: 'bad_key', status: 400 };
    for (const p of purchasesFrom(q.items, PRODUCTS)) {
      if (p.revoked) {
        await db.refundPurchase('microsoft', p.tx);
        continue;
      }
      const r = await db.recordPurchase(account, { store: 'microsoft', tx: p.tx, product: p.product, at: p.at });
      if (r === 'other_account') continue;
      if (p.consume) await consumeItem(token, key, account, p.item);
    }
    // 購買用的金鑰（選填）：查訂閱有沒有取消自動續訂
    const purchaseKey = String(body.purchaseKey ?? '');
    const recurrences = purchaseKey && purchaseKey.length <= 8192 && keyUserId(purchaseKey) === account ? await queryRecurrences(token, purchaseKey) : [];
    return { ok: true, subscription: activeSubscription(q.items, Date.now(), recurrences) };
  } catch {
    return { ok: false, error: 'upstream', status: 502 };
  }
}

/** Microsoft Store 的設定檢查（不含祕密）：三種 token 換不換得到。GET /api/store/microsoft/status */
export async function msStatus(request, env) {
  if (!env.ACCOUNTS) return json({ error: 'not_configured' }, 503);
  const ip = request.headers.get('CF-Connecting-IP') ?? '';
  if (await accounts(env).limited(`rl:msstatus:${ip}`, 30, HOUR)) return json({ error: 'rate' }, 429);
  const cfg = msConfig(env);
  if (!cfg) return json({ configured: false });
  const out = { configured: true };
  for (const [name, aud] of [['service', AUD_SERVICE], ['collections', AUD_COLLECTIONS], ['purchase', AUD_PURCHASE]]) {
    try {
      await msToken(cfg, aud);
      out[name] = true;
    } catch (e) {
      out[name] = false;
      out[`${name}Error`] = String(e?.message ?? '');
    }
  }
  return json(out);
}

/** Google Play 的即時通知：/** Google Play 的即時通知：續訂記一筆新的、退款扣掉。回 2xx 就不會重送；暫時失敗回 500 讓 Google 稍後重送。 */
export async function playNotification(request, env) {
  if (request.method !== 'POST') return json({ error: 'method' }, 405);
  if (!env.ACCOUNTS) return json({ error: 'not_configured' }, 503);
  // 推送網址帶 ?secret=…（Cloudflare 的 PLAY_RTDN_SECRET）；沒設定就不檢查（內容一律再向 Google 查一次為準）
  if (env.PLAY_RTDN_SECRET && new URL(request.url).searchParams.get('secret') !== env.PLAY_RTDN_SECRET) return json({ error: 'forbidden' }, 403);
  const body = await readJson(request);
  const n = parseNotification(body);
  const db = accounts(env);
  if (n.kind === 'voided') {
    if (n.orderId) await db.refundPurchase('google', n.orderId);
    return json({ ok: true });
  }
  if (n.kind !== 'subscription' || !n.token) return json({ ok: true });
  const owner = await db.tokenOwner('google', n.token);
  const sa = serviceAccount(env);
  if (!owner || !sa) return json({ ok: true });
  try {
    const access = await playToken(sa);
    const v = await verifySubscription(access, n.token);
    if (v.ok && (!v.account || v.account === owner.account)) {
      await db.recordPurchase(owner.account, { store: 'google', tx: v.orderId, product: v.productId, at: Date.now() });
      if (!v.acknowledged) await acknowledgeSubscription(access, v.productId, n.token);
    }
  } catch {
    return json({ error: 'upstream' }, 500);
  }
  return json({ ok: true });
}
