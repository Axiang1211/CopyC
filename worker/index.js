// CopyC 官網的 Worker：其他檔案都直接由 Workers 靜態資產回應，
// 只有 /assets/video/* 與 /sync/* 會先經過這裡（見 wrangler.jsonc 的 run_worker_first）。
// - /assets/video/*：靜態資產不支援 Range 請求，而 iOS / macOS 的 Safari 播放 MP4 一定要分段下載，所以在這裡補上 206。
// - /sync/ws：App 的即時同步中繼（見 relay.js）。
// - /api/report、/api/issues：錯誤回報與官網的問題列表（見 reports.js）。
// - /admin/：錯誤回報後台，只有通過 Cloudflare Access 才看得到（見 access.js）。
// - /api/auth/*、/api/account*、/auth/apple/*：CopyC 帳號（Google／Apple 登入，見 auth.js）。

import { googleKeys, verifyIdToken } from './google-jwt.js';
import { isJwt, verifyAccessToken } from './google-access.js';
import { deviceParam, versionParam } from './relay-route.js';
import { isCopyCToken, verifyToken } from './account-core.js';
import { accountApi, appleWeb, msStatus, playNotification, playStatus } from './auth.js';
import { LIMITS, parseReport } from './reports-core.js';
import { accessConfig, accessKeys, verifyAccess } from './access.js';
import { ADMIN_CSS, ADMIN_HTML, ADMIN_JS } from './admin-page.js';

export { Relay } from './relay.js';
export { Reports } from './reports.js';
export { Accounts } from './accounts.js';

const RANGE = /^bytes=(\d*)-(\d*)$/;

/**
 * 驗證登入後，把 WebSocket 交給這個帳號的房間。
 * - 新版 App 送 CopyC 的存取 token（房間寫在 token 裡）。
 * - 舊版 App 送 Google 的 token：查這個 Google 帳號現在屬於哪個 CopyC 帳號，進同一個房間。
 */
async function sync(request, env) {
  if (new URL(request.url).pathname !== '/sync/ws') return new Response('Not found', { status: 404 });
  if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected WebSocket', { status: 426 });
  if (!env.RELAY) return new Response('Sync is not configured', { status: 503 });
  const auth = request.headers.get('Authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  let room;
  if (isCopyCToken(token)) {
    room = (await verifyToken(env.SESSION_SECRET, token, 'acc'))?.r ?? null;
  } else {
    // GOOGLE_CLIENT_ID 在 Cloudflare 主控台設定；還沒設定時回 503，App 會很久之後再試
    if (!env.GOOGLE_CLIENT_ID) return new Response('Sync is not configured', { status: 503 });
    let sub;
    try {
      // 電腦版送 id_token（用戶端 GOOGLE_CLIENT_ID）；Android 版送 access token（用戶端 GOOGLE_CLIENT_ID_ANDROID）
      sub = isJwt(token)
        ? await verifyIdToken(token, { audience: env.GOOGLE_CLIENT_ID, keys: await googleKeys() })
        : await verifyAccessToken(token, { audience: env.GOOGLE_CLIENT_ID_ANDROID });
    } catch {
      return new Response('Upstream error', { status: 502 });
    }
    if (sub) {
      room = sub;
      if (env.ACCOUNTS) {
        try {
          room = await env.ACCOUNTS.get(env.ACCOUNTS.idFromName('global')).roomForGoogle(sub);
        } catch {}
      }
    }
  }
  if (!room) return new Response('Unauthorized', { status: 401 });
  const target = env.RELAY.get(env.RELAY.idFromName(room));
  // 只轉交升級請求、裝置 ID 與協定版本，token 不會傳進房間
  const params = new URLSearchParams();
  const device = deviceParam(request.url);
  if (device) params.set('d', device);
  const version = versionParam(request.url);
  if (version) params.set('v', String(version));
  const inner = `https://relay.internal/ws${params.size ? `?${params}` : ''}`;
  return target.fetch(new Request(inner, { headers: { Upgrade: 'websocket' } }));
}

/* ---------------- 錯誤回報 ---------------- */

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });

const reportsDb = (env) => env.REPORTS.get(env.REPORTS.idFromName('global'));

/** 只存來源 IP 的雜湊（頻率限制用），不存 IP 本身。 */
async function hashIp(ip) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`copyc-ip-1:${ip}`));
  return [...new Uint8Array(digest).slice(0, 12)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function api(request, env) {
  const path = new URL(request.url).pathname;
  if (path.startsWith('/api/auth/') || path === '/api/account' || path.startsWith('/api/account/')) return accountApi(request, env, path);
  if (path === '/api/store/google') return playNotification(request, env);
  if (path === '/api/store/google/status') return playStatus(request, env);
  if (path === '/api/store/microsoft/status') return msStatus(request, env);
  if (!env.REPORTS) return json({ error: 'not_configured' }, 503);
  if (path === '/api/report') {
    if (request.method !== 'POST') return json({ error: 'method' }, 405);
    if (Number(request.headers.get('Content-Length') ?? 0) > LIMITS.body) return json({ error: 'too_large' }, 413);
    const text = await request.text();
    if (text.length > LIMITS.body) return json({ error: 'too_large' }, 413);
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      return json({ error: 'bad_json' }, 400);
    }
    const parsed = parseReport(body);
    if (!parsed.ok) return json({ error: parsed.error }, 400);
    const ip = request.headers.get('CF-Connecting-IP');
    const result = await reportsDb(env).addReport(parsed.report, ip ? await hashIp(ip) : '');
    return json(result, result.ok ? 200 : 429);
  }
  if (path === '/api/issues') {
    if (request.method !== 'GET') return json({ error: 'method' }, 405);
    return json(await reportsDb(env).publicIssues(), 200, { 'Cache-Control': 'public, max-age=60', 'X-CopyC-Reports': '1' });
  }
  return json({ error: 'not_found' }, 404);
}

const ADMIN_CSP =
  "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

function adminAsset(body, type) {
  return new Response(body, {
    headers: {
      'Content-Type': `${type}; charset=utf-8`,
      'Cache-Control': 'no-store',
      'Content-Security-Policy': ADMIN_CSP,
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Robots-Tag': 'noindex',
    },
  });
}

async function admin(request, env) {
  const url = new URL(request.url);
  const cfg = accessConfig(env);
  if (!cfg || !env.REPORTS) {
    return new Response('後台尚未設定：請依 docs/error-reports.md 設定 Cloudflare Access。', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Robots-Tag': 'noindex' },
    });
  }
  let who = null;
  try {
    who = await verifyAccess(request.headers.get('Cf-Access-Jwt-Assertion') ?? '', { ...cfg, keys: await accessKeys(cfg.certs) });
  } catch {
    return new Response('Upstream error', { status: 502 });
  }
  if (!who) return new Response('Forbidden', { status: 403 });

  const path = url.pathname;
  if (path === '/admin') return Response.redirect(`${url.origin}/admin/`, 302);
  if (path === '/admin/') return adminAsset(ADMIN_HTML, 'text/html');
  if (path === '/admin/app.js') return adminAsset(ADMIN_JS, 'text/javascript');
  if (path === '/admin/app.css') return adminAsset(ADMIN_CSS, 'text/css');
  if (!path.startsWith('/admin/api/')) return new Response('Not found', { status: 404 });

  const db = reportsDb(env);
  const action = path.slice('/admin/api/'.length);
  if (request.method === 'GET') {
    if (action === 'overview') return json({ ...(await db.adminOverview()), who });
    if (action === 'reports') return json(await db.adminReports(url.searchParams.get('sig') ?? ''));
    if (action === 'report') return json(await db.adminReport(url.searchParams.get('id') ?? ''));
    return json({ error: 'not_found' }, 404);
  }
  if (request.method !== 'POST') return json({ error: 'method' }, 405);
  // 只接受從後台頁面本身送出的修改
  if (request.headers.get('Origin') !== url.origin) return json({ error: 'origin' }, 403);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'bad_json' }, 400);
  }
  const sig = String(body?.sig ?? '');
  if (action === 'status') return json({ ok: await db.setStatus(sig, String(body?.status ?? '')) });
  if (action === 'read') return json({ ok: await db.markRead(sig) });
  if (action === 'delete') return json({ ok: await db.deleteIssue(sig) });
  return json({ error: 'not_found' }, 404);
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path.startsWith('/sync/')) return sync(request, env);
    if (path.startsWith('/api/')) return api(request, env);
    if (path.startsWith('/auth/apple/')) return appleWeb(request, env, path);
    if (path === '/admin' || path.startsWith('/admin/')) return admin(request, env);
    const res = await env.ASSETS.fetch(request);
    const range = request.headers.get('Range');
    if (!range || res.status !== 200) return res;

    const match = RANGE.exec(range.trim());
    if (!match || (match[1] === '' && match[2] === '')) return res;

    const body = await res.arrayBuffer();
    const size = body.byteLength;
    let start;
    let end;
    if (match[1] === '') {
      // bytes=-N：最後 N 個位元組
      start = Math.max(0, size - Number(match[2]));
      end = size - 1;
    } else {
      start = Number(match[1]);
      end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
    }
    if (start >= size || start > end) {
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
    }

    const headers = new Headers(res.headers);
    headers.set('Accept-Ranges', 'bytes');
    headers.set('Content-Range', `bytes ${start}-${end}/${size}`);
    headers.set('Content-Length', String(end - start + 1));
    return new Response(body.slice(start, end + 1), { status: 206, headers });
  },
};
