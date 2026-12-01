// 後台（/admin）由 Cloudflare Access 保護：Access 驗證過的請求會帶 Cf-Access-Jwt-Assertion。
// Worker 自己再驗一次簽章、發行者與受眾，所以就算 Access 沒設好或被繞過，後台也不會公開。
// 需要在 Cloudflare 主控台設定兩個變數（見 docs/error-reports.md）：
//   ACCESS_TEAM：Zero Trust 的團隊名稱（https://<團隊>.cloudflareaccess.com 的 <團隊>）
//   ACCESS_AUD：Access 應用程式的 Application Audience (AUD) Tag

const SKEW_S = 60;
let cache = { url: '', keys: null, until: 0 };

function b64urlBytes(s) {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function b64urlJson(s) {
  return JSON.parse(new TextDecoder().decode(b64urlBytes(s)));
}

/** 從環境變數取得 Access 設定；還沒設定時回傳 null（後台回 503）。 */
export function accessConfig(env) {
  const team = String(env.ACCESS_TEAM ?? '').trim();
  const aud = String(env.ACCESS_AUD ?? '').trim();
  if (!/^[a-z0-9-]{1,63}$/i.test(team) || !aud) return null;
  const issuer = `https://${team}.cloudflareaccess.com`;
  // ACCESS_CERTS_URL 只給本機測試用；正式環境不用設定
  return { issuer, aud, certs: env.ACCESS_CERTS_URL || `${issuer}/cdn-cgi/access/certs` };
}

export async function accessKeys(url, fetchImpl = fetch, now = Date.now()) {
  if (cache.url === url && cache.keys && now < cache.until) return cache.keys;
  const res = await fetchImpl(url);
  if (!res.ok) throw new Error(`access certs ${res.status}`);
  const { keys } = await res.json();
  cache = { url, keys, until: now + 3600_000 };
  return keys;
}

export function resetAccessCache() {
  cache = { url: '', keys: null, until: 0 };
}

/**
 * 驗證 Access 的 JWT。成功回傳登入者的 email（沒有 email 就回 'access'），失敗回 null。
 * @param {string} token
 * @param {{ issuer: string, aud: string, keys: object[], now?: number }} opts
 */
export async function verifyAccess(token, { issuer, aud, keys, now = Date.now() }) {
  const parts = typeof token === 'string' ? token.split('.') : [];
  if (parts.length !== 3) return null;
  let header;
  let claims;
  try {
    header = b64urlJson(parts[0]);
    claims = b64urlJson(parts[1]);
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
    ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlBytes(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  } catch {
    return null;
  }
  if (!ok) return null;
  const t = now / 1000;
  const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== issuer || !auds.includes(aud)) return null;
  if (typeof claims.exp !== 'number' || claims.exp + SKEW_S < t) return null;
  if (typeof claims.nbf === 'number' && claims.nbf - SKEW_S > t) return null;
  return typeof claims.email === 'string' && claims.email ? claims.email : 'access';
}
