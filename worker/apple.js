// 「用 Apple 登入」：
// - 驗證 Apple 的 identity token（RS256 JWT）：簽章、發行者、受眾、期限與 nonce。
// - 產生 client secret（ES256 JWT，用「Sign in with Apple」金鑰簽），拿來換 refresh token 與撤銷授權。
//   金鑰沒設定時照樣可以登入，只是刪除帳號時無法替使用者向 Apple 撤銷（使用者可以在 Apple ID 設定自己撤銷）。

import { b64url, fromB64url } from './account-core.js';

export const APPLE_ISSUER = 'https://appleid.apple.com';
const KEYS_URL = 'https://appleid.apple.com/auth/keys';
const TOKEN_URL = 'https://appleid.apple.com/auth/token';
const REVOKE_URL = 'https://appleid.apple.com/auth/revoke';
export const AUTHORIZE_URL = 'https://appleid.apple.com/auth/authorize';
const SKEW_S = 60;
const enc = new TextEncoder();
const dec = new TextDecoder();

let cache = { keys: null, until: 0 };

export async function appleKeys(fetchImpl = fetch, now = Date.now()) {
  if (cache.keys && now < cache.until) return cache.keys;
  const res = await fetchImpl(KEYS_URL);
  if (!res.ok) throw new Error(`apple keys ${res.status}`);
  const { keys } = await res.json();
  cache = { keys, until: now + 3600_000 };
  return keys;
}

export function resetAppleKeyCache() {
  cache = { keys: null, until: 0 };
}

const json = (s) => JSON.parse(dec.decode(fromB64url(s)));

/**
 * 驗證 Apple 的 identity token。成功回傳 { sub, email }，失敗回傳 null。
 * @param {string} token
 * @param {{ audience: string[], keys: object[], nonce?: string[], now?: number }} opts
 *   nonce：可以接受的 nonce（網頁登入是原始值；iOS 原生登入是 SHA-256 雜湊）；沒給就不檢查
 */
export async function verifyAppleToken(token, { audience, keys, nonce, now = Date.now() }) {
  const parts = typeof token === 'string' && token.length < 8192 ? token.split('.') : [];
  if (parts.length !== 3 || !audience?.length) return null;
  let header;
  let claims;
  try {
    header = json(parts[0]);
    claims = json(parts[1]);
  } catch {
    return null;
  }
  if (header.alg !== 'RS256') return null;
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) return null;
  let ok = false;
  try {
    const key = await crypto.subtle.importKey(
      'jwk',
      { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    );
    ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, fromB64url(parts[2]), enc.encode(`${parts[0]}.${parts[1]}`));
  } catch {
    return null;
  }
  if (!ok) return null;
  const t = now / 1000;
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== APPLE_ISSUER || !aud.some((a) => audience.includes(a))) return null;
  if (typeof claims.exp !== 'number' || claims.exp + SKEW_S < t) return null;
  if (typeof claims.iat === 'number' && claims.iat - SKEW_S > t) return null;
  if (nonce && !nonce.includes(claims.nonce)) return null;
  if (typeof claims.sub !== 'string' || !claims.sub) return null;
  return { sub: claims.sub, email: typeof claims.email === 'string' ? claims.email : '' };
}

/** Apple 登入的設定（Cloudflare 主控台的變數與祕密）。沒有 Services ID 就是還沒開放。 */
export function appleConfig(env) {
  const servicesId = String(env.APPLE_SERVICES_ID ?? '').trim();
  if (!servicesId) return null;
  const bundleIds = String(env.APPLE_BUNDLE_IDS ?? 'top.dreamsworld.copyc')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return {
    servicesId,
    bundleIds,
    redirect: String(env.APPLE_REDIRECT_URI || 'https://www.copyc.app.dreamsworld.top/auth/apple/callback'),
    teamId: String(env.APPLE_TEAM_ID ?? '').trim(),
    keyId: String(env.APPLE_KEY_ID ?? '').trim(),
    privateKey: String(env.APPLE_PRIVATE_KEY ?? '').trim(),
  };
}

function pemBody(pem) {
  return fromB64url(
    pem
      .replace(/-----[^-]+-----/g, '')
      .replace(/\s+/g, '')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, ''),
  );
}

/** client secret：ES256 JWT（iss＝Team ID、sub＝client_id），有效 10 分鐘。金鑰沒設定時回傳 null。 */
export async function clientSecret(cfg, clientId, now = Date.now()) {
  if (!cfg?.teamId || !cfg.keyId || !cfg.privateKey) return null;
  const header = b64url(enc.encode(JSON.stringify({ alg: 'ES256', kid: cfg.keyId })));
  const iat = Math.floor(now / 1000);
  const claims = b64url(enc.encode(JSON.stringify({ iss: cfg.teamId, iat, exp: iat + 600, aud: APPLE_ISSUER, sub: clientId })));
  const key = await crypto.subtle.importKey('pkcs8', pemBody(cfg.privateKey), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${header}.${claims}`));
  return `${header}.${claims}.${b64url(new Uint8Array(sig))}`;
}

/** 授權碼換 refresh token（只為了之後能撤銷）；失敗回傳空字串。 */
export async function exchangeCode(cfg, clientId, code, redirect, fetchImpl = fetch) {
  const secret = await clientSecret(cfg, clientId).catch(() => null);
  if (!secret || !code) return '';
  const body = new URLSearchParams({ client_id: clientId, client_secret: secret, code, grant_type: 'authorization_code' });
  if (redirect) body.set('redirect_uri', redirect);
  try {
    const res = await fetchImpl(TOKEN_URL, { method: 'POST', body });
    if (!res.ok) return '';
    const data = await res.json();
    return typeof data.refresh_token === 'string' ? data.refresh_token : '';
  } catch {
    return '';
  }
}

/** 刪除帳號時撤銷 Apple 的授權。 */
export async function revoke(cfg, clientId, refreshToken, fetchImpl = fetch) {
  const secret = await clientSecret(cfg, clientId).catch(() => null);
  if (!secret || !refreshToken) return false;
  const body = new URLSearchParams({ client_id: clientId, client_secret: secret, token: refreshToken, token_type_hint: 'refresh_token' });
  try {
    return (await fetchImpl(REVOKE_URL, { method: 'POST', body })).ok;
  } catch {
    return false;
  }
}
