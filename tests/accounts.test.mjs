import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  b64url,
  fromB64url,
  parseGrant,
  parseKeyRequest,
  signToken,
  tierOf,
  validReturn,
  verificationCode,
  verifyToken,
} from '../worker/account-core.js';
import { AccountService, AccountStore } from '../worker/account-store.js';
import { clientSecret, verifyAppleToken } from '../worker/apple.js';
import { accountApi } from '../worker/auth.js';

/** node:sqlite 轉成 Durable Object 的 sql.exec 介面 */
function memorySql() {
  const db = new DatabaseSync(':memory:');
  return {
    exec(query, ...params) {
      if (!params.length && query.trim().split(';').filter((s) => s.trim()).length > 1) {
        db.exec(query);
        return { toArray: () => [] };
      }
      const rows = db.prepare(query).all(...params);
      return { toArray: () => rows };
    },
  };
}

const SECRET = 'test-secret-0123456789';
const DEV_A = '0123456789abcdef';
const DEV_B = 'fedcba9876543210';
const PUB = Buffer.alloc(32, 7).toString('base64');

test('tokens: signed, typed and time limited', async () => {
  const now = 1_800_000_000_000;
  const t = await signToken(SECRET, { k: 'acc', a: 'a1', r: 'room' }, 60, now);
  assert.equal((await verifyToken(SECRET, t, 'acc', now))?.a, 'a1');
  assert.equal(await verifyToken(SECRET, t, 'st', now), null, 'wrong kind');
  assert.equal(await verifyToken('other-secret', t, 'acc', now), null, 'wrong secret');
  assert.equal(await verifyToken(SECRET, t, 'acc', now + 61_000), null, 'expired');
  const [v, body, mac] = t.split('.');
  const forged = b64url(new TextEncoder().encode(JSON.stringify({ k: 'acc', a: 'evil', r: 'x', exp: 9e9 })));
  assert.equal(await verifyToken(SECRET, `${v}.${forged}.${mac}`, 'acc', now), null, 'tampered');
  assert.equal(await verifyToken(SECRET, `${v}.${body}`, 'acc', now), null);
});

test('only loopback and the Android scheme are allowed as return targets', () => {
  assert.ok(validReturn('http://127.0.0.1:53121/apple'));
  assert.ok(validReturn('http://127.0.0.1:53121/'));
  assert.ok(validReturn('copyc://auth'));
  for (const bad of ['https://evil.example/', 'http://127.0.0.1.evil.example:5000/', 'http://localhost:5000/', 'http://127.0.0.1:80/', 'copyc://auth/x', 'http://127.0.0.1:5000/a?b']) {
    assert.equal(validReturn(bad), false, bad);
  }
});

test('verification code is six digits and stable (the apps compute the same value)', async () => {
  const code = await verificationCode(PUB);
  assert.match(code, /^\d{6}$/);
  assert.equal(code, await verificationCode(PUB));
  assert.notEqual(code, await verificationCode(Buffer.alloc(32, 8).toString('base64')));
  // 與 Rust 端（src-tauri/src/cloud/handover.rs 的測試）相同的值
  assert.equal(code, '222755');
});

test('key request and grant fields are validated', () => {
  assert.equal(parseKeyRequest({ device: DEV_A, pub: PUB, platform: 'windows', name: ' My PC ' }).request.name, 'My PC');
  assert.equal(parseKeyRequest({ device: 'xyz', pub: PUB, platform: 'windows' }).ok, false);
  assert.equal(parseKeyRequest({ device: DEV_A, pub: 'abc', platform: 'windows' }).ok, false);
  assert.equal(parseKeyRequest({ device: DEV_A, pub: PUB, platform: 'beos' }).ok, false);
  assert.equal(parseGrant({ device: DEV_B, pub: PUB, sealed: Buffer.alloc(90, 1).toString('base64') }).ok, true);
  assert.equal(parseGrant({ device: DEV_B, pub: PUB, sealed: '<script>' }).ok, false);
});

test('store: Google accounts keep the old room, Apple accounts get their own', () => {
  const s = new AccountStore(memorySql());
  const g = s.signIn('google', '1234567890', 'me@gmail.com');
  assert.equal(g.created, true);
  assert.equal(g.account.room, '1234567890');
  assert.equal(s.signIn('google', '1234567890', '').account.id, g.account.id, 'same identity, same account');
  const a = s.signIn('apple', '001.abc', 'x@privaterelay.appleid.com');
  assert.equal(a.account.room, `acct:${a.account.id}`);
  assert.equal(s.roomForGoogle('1234567890'), '1234567890');
  assert.equal(s.roomForGoogle('999'), '999', 'unknown Google account keeps its own room');
});

test('store: linking and unlinking', () => {
  const s = new AccountStore(memorySql());
  const a = s.signIn('apple', 'apple-1', '').account.id;
  const b = s.signIn('google', 'google-2', '').account.id;
  assert.equal(s.link(a, 'google', 'google-1', 'me@gmail.com'), 'ok');
  assert.equal(s.link(a, 'google', 'google-1', ''), 'already');
  assert.equal(s.link(a, 'google', 'google-3', ''), 'has_provider');
  assert.equal(s.link(a, 'google', 'google-2', ''), 'linked_elsewhere');
  assert.equal(s.signIn('google', 'google-1', '').account.id, a, 'either identity signs in to the same account');
  // 用 Apple 建立的帳號綁了 Google 之後，舊版 App 用這個 Google 帳號會進同一個房間
  assert.equal(s.roomForGoogle('google-1'), `acct:${a}`);
  assert.deepEqual(s.identities(a).map((i) => i.provider), ['apple', 'google']);
  assert.equal(s.unlink(a, 'apple'), 'ok');
  assert.equal(s.unlink(a, 'google'), 'last');
  assert.equal(s.unlink(b, 'apple'), 'none');
});

test('store: sessions and one-time codes', async () => {
  const s = new AccountStore(memorySql());
  const id = s.signIn('google', 'g', '').account.id;
  const refresh = await s.newSession(id, DEV_A);
  assert.deepEqual(await s.useSession(refresh), { account: id, device: DEV_A });
  assert.equal(await s.useSession('x'.repeat(43)), null);
  await s.dropSession(refresh);
  assert.equal(await s.useSession(refresh), null);
  const code = await s.newCode(id, 1000);
  assert.equal(await s.takeCode(code, 2000), id);
  assert.equal(await s.takeCode(code, 2000), null, 'codes work once');
  const late = await s.newCode(id, 1000);
  assert.equal(await s.takeCode(late, 1000 + 6 * 60_000), null, 'codes expire');
});

test('store: key fingerprint and key requests', () => {
  const s = new AccountStore(memorySql());
  const id = s.signIn('apple', 'a', '').account.id;
  assert.deepEqual(s.setKey(id, '1111111111111111', false), { ok: true, keyId: '1111111111111111' });
  assert.deepEqual(s.setKey(id, '2222222222222222', false), { ok: false, keyId: '1111111111111111' });
  const r = s.addKeyRequest(id, { device: DEV_B, name: 'Phone', platform: 'android', pub: PUB }, 1000);
  assert.equal(r.ok, true);
  assert.equal(s.pendingKeyRequests(id, 2000).length, 1);
  assert.equal(s.keyRequest(id, r.id, 2000).status, 'pending');
  assert.equal(s.answerKeyRequest(id, r.id, { device: DEV_B, pub: PUB, sealed: 'x' }, 2000), false, 'a device cannot approve itself');
  assert.equal(s.answerKeyRequest(id, r.id, { device: DEV_A, pub: PUB, sealed: 'c2VhbGVk' }, 2000), true);
  assert.deepEqual(s.keyRequest(id, r.id, 3000), { status: 'granted', pub: PUB, sealed: 'c2VhbGVk', by: DEV_A });
  assert.equal(s.answerKeyRequest(id, r.id, null, 3000), false, 'already answered');
  // 過期
  const old = s.addKeyRequest(id, { device: DEV_B, name: 'Phone', platform: 'android', pub: PUB }, 10_000);
  assert.equal(s.keyRequest(id, old.id, 10_000 + 16 * 60_000).status, 'expired');
  // 換金鑰（force）：等待中的請求作廢
  const pending = s.addKeyRequest(id, { device: DEV_B, name: 'Phone', platform: 'android', pub: PUB }, 50_000);
  assert.equal(s.setKey(id, '2222222222222222', true, 50_001).ok, true);
  assert.equal(s.keyRequest(id, pending.id, 50_002).status, 'expired');
  // 上限
  for (let i = 0; i < 5; i++) s.addKeyRequest(id, { device: `${i}`.repeat(16), name: 'x', platform: 'ios', pub: PUB }, 60_000);
  assert.equal(s.addKeyRequest(id, { device: DEV_A, name: 'x', platform: 'ios', pub: PUB }, 60_000).error, 'too_many');
});

test('store: deleting an account removes everything and returns Apple tokens to revoke', async () => {
  const s = new AccountStore(memorySql());
  const id = s.signIn('apple', 'apple-x', '').account.id;
  s.setAppleRefresh('apple-x', 'svc rt');
  s.link(id, 'google', 'gx', '');
  const refresh = await s.newSession(id, DEV_A);
  assert.deepEqual(s.deleteAccount(id), { room: `acct:${id}`, apple: ['svc rt'] });
  assert.equal(s.account(id), null);
  assert.equal(await s.useSession(refresh), null);
  assert.equal(s.identity('google', 'gx'), null);
  assert.equal(s.signIn('google', 'gx', '').created, true, 'the Google account can start over');
});

test('tiers follow cumulative spending: over $2 Plus, over $10 Pro, over $50 Max', () => {
  assert.equal(tierOf(0), 'free');
  assert.equal(tierOf(200), 'free');
  assert.equal(tierOf(201), 'plus');
  assert.equal(tierOf(1000), 'plus');
  assert.equal(tierOf(1001), 'pro');
  assert.equal(tierOf(5000), 'pro');
  assert.equal(tierOf(5001), 'max');
});

test('store: purchases count once, refunds are excluded, tiers grow with spending', () => {
  const s = new AccountStore(memorySql());
  const svc = new AccountService(s);
  const id = s.signIn('apple', 'a', '').account.id;
  const other = s.signIn('google', 'g', '').account.id;
  const buy = (tx, product, account = id) => s.recordPurchase(account, { store: 'apple', tx, product, at: 1 });
  assert.equal(buy('t1', 'top.dreamsworld.copyc.tip.2'), 'ok');
  assert.equal(buy('t1', 'top.dreamsworld.copyc.tip.2'), 'duplicate');
  assert.equal(buy('t1', 'top.dreamsworld.copyc.tip.2', other), 'other_account');
  assert.equal(buy('t2', 'top.dreamsworld.copyc.unknown'), 'unknown_product');
  assert.equal(s.spent(id), 199);
  assert.equal(svc.view(id).spent, 199);
  buy('t3', 'top.dreamsworld.copyc.monthly.1');
  assert.equal(s.spent(id), 298);
  // 每次續訂都是一筆
  for (let i = 0; i < 4; i++) buy(`r${i}`, 'top.dreamsworld.copyc.monthly.3');
  assert.equal(s.spent(id), 298 + 4 * 299);
  assert.equal(tierOf(s.spent(id)), 'pro');
  s.refundPurchase('apple', 'r0');
  assert.equal(s.spent(id), 298 + 3 * 299);
  assert.equal(s.spent(other), 0);
  s.deleteAccount(id);
  assert.equal(s.spent(id), 0);
});

test('rate limit counts per window', () => {
  const s = new AccountStore(memorySql());
  assert.equal(s.limited('k', 2, 1000, 0), false);
  assert.equal(s.limited('k', 2, 1000, 10), false);
  assert.equal(s.limited('k', 2, 1000, 20), true);
  assert.equal(s.limited('k', 2, 1000, 1500), false, 'new window');
});

/* ---------------- Apple ---------------- */

async function rsaPair() {
  const { publicKey, privateKey } = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  return { jwk: { ...(await crypto.subtle.exportKey('jwk', publicKey)), kid: 'k1' }, privateKey };
}

async function jwt(privateKey, claims, kid = 'k1') {
  const enc = (o) => b64url(new TextEncoder().encode(JSON.stringify(o)));
  const head = `${enc({ alg: 'RS256', kid })}.${enc(claims)}`;
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(head));
  return `${head}.${b64url(new Uint8Array(sig))}`;
}

test('Apple identity tokens: signature, issuer, audience, expiry and nonce', async () => {
  const { jwk, privateKey } = await rsaPair();
  const now = 1_800_000_000_000;
  const base = { iss: 'https://appleid.apple.com', aud: 'top.dreamsworld.copyc.signin', sub: '001.abc', exp: now / 1000 + 600, iat: now / 1000, nonce: 'n1', email: 'x@privaterelay.appleid.com' };
  const opts = { audience: ['top.dreamsworld.copyc.signin'], keys: [jwk], nonce: ['n1'], now };
  assert.deepEqual(await verifyAppleToken(await jwt(privateKey, base), opts), { sub: '001.abc', email: 'x@privaterelay.appleid.com' });
  assert.equal(await verifyAppleToken(await jwt(privateKey, { ...base, aud: 'other' }), opts), null);
  assert.equal(await verifyAppleToken(await jwt(privateKey, { ...base, iss: 'https://evil' }), opts), null);
  assert.equal(await verifyAppleToken(await jwt(privateKey, { ...base, exp: now / 1000 - 3600 }), opts), null);
  assert.equal(await verifyAppleToken(await jwt(privateKey, { ...base, nonce: 'n2' }), opts), null);
  assert.equal(await verifyAppleToken(await jwt(privateKey, base, 'unknown'), opts), null);
  const other = await rsaPair();
  assert.equal(await verifyAppleToken(await jwt(other.privateKey, base), opts), null, 'signed by someone else');
});

test('Apple client secret is a valid ES256 JWT', async () => {
  const { publicKey, privateKey } = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const pkcs8 = Buffer.from(await crypto.subtle.exportKey('pkcs8', privateKey)).toString('base64');
  const pem = `-----BEGIN PRIVATE KEY-----\n${pkcs8.match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----`;
  const secret = await clientSecret({ teamId: 'TEAM123456', keyId: 'KEY1234567', privateKey: pem }, 'top.dreamsworld.copyc.signin', 1_800_000_000_000);
  const [h, c, s] = secret.split('.');
  const claims = JSON.parse(new TextDecoder().decode(fromB64url(c)));
  assert.equal(claims.iss, 'TEAM123456');
  assert.equal(claims.sub, 'top.dreamsworld.copyc.signin');
  assert.equal(claims.aud, 'https://appleid.apple.com');
  assert.ok(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, fromB64url(s), new TextEncoder().encode(`${h}.${c}`)));
  assert.equal(await clientSecret({ teamId: '', keyId: '', privateKey: '' }, 'x'), null);
});

/* ---------------- HTTP 介面（用替身代替 Durable Object） ---------------- */

function fakeEnv() {
  const svc = new AccountService(new AccountStore(memorySql()));
  const notes = [];
  const closed = [];
  return {
    svc,
    notes,
    closed,
    SESSION_SECRET: SECRET,
    ACCOUNTS: { idFromName: (n) => n, get: () => svc },
    RELAY: { idFromName: (n) => n, get: (room) => ({ notify: (m) => notes.push([room, JSON.parse(m)]), closeAll: () => closed.push(room) }) },
  };
}

async function call(env, method, path, { body, token } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await accountApi(new Request(`https://x${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined }), env, path);
  return { status: res.status, data: await res.json() };
}

test('api: sign in with a one-time code, approve a new device, delete the account', async () => {
  const env = fakeEnv();
  const { id } = env.svc.signIn('apple', 'apple-1', 'me@icloud.com');

  // 第一台裝置：用一次性代碼換 token
  const code = await env.svc.newCode(id);
  const first = await call(env, 'POST', '/api/auth/exchange', { body: { code, device: DEV_A } });
  assert.equal(first.status, 200);
  assert.deepEqual(first.data.account.identities, [{ provider: 'apple', email: 'me@icloud.com' }]);
  assert.equal(first.data.account.tier, 'free');
  assert.equal(first.data.account.spentCents, 0);
  const tokenA = first.data.access;
  assert.equal((await call(env, 'POST', '/api/auth/exchange', { body: { code, device: DEV_A } })).status, 401, 'code used');

  // 記錄金鑰指紋
  assert.equal((await call(env, 'POST', '/api/account/key', { token: tokenA, body: { keyId: 'aaaaaaaaaaaaaaaa' } })).status, 200);
  assert.equal((await call(env, 'POST', '/api/account/key', { token: tokenA, body: { keyId: 'bbbbbbbbbbbbbbbb' } })).status, 409);

  // 第二台裝置登入後請求金鑰
  const second = await call(env, 'POST', '/api/auth/exchange', { body: { code: await env.svc.newCode(id), device: DEV_B } });
  const tokenB = second.data.access;
  const req = await call(env, 'POST', '/api/account/key-requests', { token: tokenB, body: { device: DEV_B, pub: PUB, platform: 'android', name: 'Pixel' } });
  assert.equal(req.status, 200);
  assert.equal(req.data.code, await verificationCode(PUB));
  assert.deepEqual(env.notes.at(-1), [`acct:${id}`, { t: 'keyreq' }]);

  // 第一台看到請求並核准
  const list = await call(env, 'GET', '/api/account/key-requests', { token: tokenA });
  assert.equal(list.data.requests[0].name, 'Pixel');
  const sealed = Buffer.alloc(72, 3).toString('base64');
  assert.equal((await call(env, 'POST', `/api/account/key-requests/${req.data.id}`, { token: tokenA, body: { action: 'grant', device: DEV_A, pub: PUB, sealed } })).status, 200);
  const got = await call(env, 'GET', `/api/account/key-requests/${req.data.id}`, { token: tokenB });
  assert.deepEqual(got.data, { status: 'granted', pub: PUB, sealed, by: DEV_A });

  // 長效 token 換新的存取 token
  const refreshed = await call(env, 'POST', '/api/auth/refresh', { body: { refresh: second.data.refresh } });
  assert.equal(refreshed.status, 200);
  assert.ok((await verifyToken(SECRET, refreshed.data.access, 'acc'))?.r.startsWith('acct:'));

  // 綁定 Apple 用的票券
  const ticket = await call(env, 'POST', '/api/account/link-ticket', { token: tokenA });
  assert.equal((await verifyToken(SECRET, ticket.data.ticket, 'lk'))?.a, id);

  // 沒登入、token 錯誤
  assert.equal((await call(env, 'GET', '/api/account')).status, 401);
  assert.equal((await call(env, 'GET', '/api/account', { token: 'v1.x.y' })).status, 401);

  // 刪除帳號：連線關閉、長效 token 失效
  assert.equal((await call(env, 'DELETE', '/api/account', { token: tokenA })).status, 200);
  assert.deepEqual(env.closed, [`acct:${id}`]);
  assert.equal((await call(env, 'POST', '/api/auth/refresh', { body: { refresh: second.data.refresh } })).status, 401);
  assert.equal((await call(env, 'GET', '/api/account', { token: tokenA })).status, 401, 'old access token no longer finds the account');
});

test('api: config tells the apps whether Sign in with Apple is available', async () => {
  const env = fakeEnv();
  assert.deepEqual((await call(env, 'GET', '/api/auth/config')).data, { accounts: true, apple: false });
  assert.deepEqual((await call({ ...env, APPLE_SERVICES_ID: 'top.dreamsworld.copyc.signin' }, 'GET', '/api/auth/config')).data, { accounts: true, apple: true });
});

test('api: not configured without the session secret', async () => {
  const env = { ...fakeEnv(), SESSION_SECRET: '' };
  assert.equal((await call(env, 'POST', '/api/auth/exchange', { body: { code: 'x', device: DEV_A } })).status, 503);
});

/* ---------------- Google Play 購買（用假的 Google 回應） ---------------- */

import { playNotification } from '../worker/auth.js';
import { parseNotification, resetTokenCache } from '../worker/google-play.js';

async function fakeServiceAccount() {
  const { privateKey } = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const pkcs8 = Buffer.from(await crypto.subtle.exportKey('pkcs8', privateKey)).toString('base64');
  return JSON.stringify({ client_email: 'play@copyc.iam.gserviceaccount.com', private_key: `-----BEGIN PRIVATE KEY-----\n${pkcs8}\n-----END PRIVATE KEY-----\n` });
}

/** 假的 Google：記錄呼叫，依網址回應。 */
function fakeGoogle(state) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    calls.push(`${init.method ?? 'GET'} ${u.replace('https://androidpublisher.googleapis.com/androidpublisher/v3/applications/top.dreamsworld.copyc/', '')}`);
    const ok = (data) => new Response(data === undefined ? '' : JSON.stringify(data), { status: 200 });
    if (u === 'https://oauth2.googleapis.com/token') return ok({ access_token: 'ya29.test', expires_in: 3600 });
    if (u.includes(':consume') || u.includes(':acknowledge')) return ok();
    if (u.includes('/purchases/products/')) return state.product ? ok(state.product) : new Response('{}', { status: 404 });
    if (u.includes('/purchases/subscriptionsv2/')) return state.sub ? ok(state.sub) : new Response('{}', { status: 404 });
    return new Response('{}', { status: 500 });
  };
  return { calls, fetchImpl };
}

test('Google Play: one-time support and monthly support raise the level; renewals add up, refunds come off', async (t) => {
  const env = { ...fakeEnv(), GOOGLE_PLAY_SERVICE_ACCOUNT: await fakeServiceAccount() };
  const { id } = env.svc.signIn('google', 'g-buyer', 'me@gmail.com');
  const code = await env.svc.newCode(id);
  const token = (await call(env, 'POST', '/api/auth/exchange', { body: { code, device: DEV_A } })).data.access;
  const state = {};
  const google = fakeGoogle(state);
  const realFetch = globalThis.fetch;
  globalThis.fetch = google.fetchImpl;
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  resetTokenCache();

  // 一次性：US$4.99
  state.product = { purchaseState: 0, orderId: 'GPA.1111-0000', obfuscatedExternalAccountId: id, consumptionState: 0, purchaseTimeMillis: '1800000000000' };
  let r = await call(env, 'POST', '/api/account/purchase', { token, body: { store: 'google', productId: 'top.dreamsworld.copyc.tip.4', token: 'tok-once' } });
  assert.equal(r.status, 200);
  assert.deepEqual([r.data.account.tier, r.data.account.spentCents], ['plus', 499]);
  assert.ok(google.calls.some((c) => c.startsWith('POST purchases/products/top.dreamsworld.copyc.tip.4/tokens/tok-once:consume')));
  // 同一筆再送一次：不重複計算
  r = await call(env, 'POST', '/api/account/purchase', { token, body: { store: 'google', productId: 'top.dreamsworld.copyc.tip.4', token: 'tok-once' } });
  assert.equal(r.data.account.spentCents, 499);

  // 別人的購買（帳號 ID 不同）：拒絕
  state.product = { purchaseState: 0, orderId: 'GPA.2222-0000', obfuscatedExternalAccountId: 'a-someone-else', consumptionState: 0 };
  r = await call(env, 'POST', '/api/account/purchase', { token, body: { store: 'google', productId: 'top.dreamsworld.copyc.tip.1', token: 'tok-other' } });
  assert.equal(r.data.error, 'other_account');

  // 還沒付款（例如便利商店付款等待中）：不計入
  state.product = { purchaseState: 2, orderId: 'GPA.3333-0000', obfuscatedExternalAccountId: id };
  r = await call(env, 'POST', '/api/account/purchase', { token, body: { store: 'google', productId: 'top.dreamsworld.copyc.tip.1', token: 'tok-pending' } });
  assert.equal(r.data.error, 'pending');

  // 每月 US$2.99：第一期
  state.sub = {
    subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
    latestOrderId: 'GPA.4444-0000',
    acknowledgementState: 'ACKNOWLEDGEMENT_STATE_PENDING',
    externalAccountIdentifiers: { obfuscatedExternalAccountId: id },
    lineItems: [{ productId: 'top.dreamsworld.copyc.monthly.3' }],
    startTime: '2027-01-01T00:00:00Z',
  };
  r = await call(env, 'POST', '/api/account/purchase', { token, body: { store: 'google', productId: 'top.dreamsworld.copyc.monthly.3', token: 'tok-sub' } });
  assert.deepEqual([r.data.account.tier, r.data.account.spentCents], ['plus', 798]);
  assert.ok(google.calls.some((c) => c.includes('purchases/subscriptions/top.dreamsworld.copyc.monthly.3/tokens/tok-sub:acknowledge')));

  // 續訂兩次（Google 的即時通知）
  const notify = (payload) =>
    playNotification(
      new Request('https://x/api/store/google', { method: 'POST', body: JSON.stringify({ message: { data: Buffer.from(JSON.stringify(payload)).toString('base64') } }) }),
      env,
    );
  for (const order of ['GPA.4444-0000..0', 'GPA.4444-0000..1']) {
    state.sub = { ...state.sub, latestOrderId: order, acknowledgementState: 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED' };
    assert.equal((await notify({ packageName: 'top.dreamsworld.copyc', subscriptionNotification: { notificationType: 2, purchaseToken: 'tok-sub' } })).status, 200);
  }
  assert.equal(env.svc.view(id).spent, 499 + 3 * 299);
  assert.equal(tierOf(env.svc.view(id).spent), 'pro');

  // 退款一期
  await notify({ packageName: 'top.dreamsworld.copyc', voidedPurchaseNotification: { purchaseToken: 'tok-sub', orderId: 'GPA.4444-0000..1' } });
  assert.equal(env.svc.view(id).spent, 499 + 2 * 299);
});

test('Google Play notifications are parsed, and purchases are off until the service account is set', async () => {
  const data = (o) => ({ message: { data: Buffer.from(JSON.stringify(o)).toString('base64') } });
  assert.deepEqual(parseNotification(data({ packageName: 'top.dreamsworld.copyc', testNotification: { version: '1.0' } })), { kind: 'test' });
  assert.equal(parseNotification(data({ packageName: 'com.other' , subscriptionNotification: {} })).kind, 'other');
  assert.equal(parseNotification({ message: { data: '!!!' } }).kind, 'bad');
  const env = fakeEnv();
  const { id } = env.svc.signIn('google', 'g2', '');
  const token = (await call(env, 'POST', '/api/auth/exchange', { body: { code: await env.svc.newCode(id), device: DEV_A } })).data.access;
  const r = await call(env, 'POST', '/api/account/purchase', { token, body: { store: 'google', productId: 'top.dreamsworld.copyc.tip.1', token: 'x' } });
  assert.equal(r.status, 503);
});
