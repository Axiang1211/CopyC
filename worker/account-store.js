// CopyC 帳號資料庫的邏輯：只依賴一個「SQL 執行器」（Durable Object 的 ctx.storage.sql，
// 或測試時的 node:sqlite 轉接），所以可以在 Node 直接測（tests/accounts.test.mjs）。
//
// - accounts：帳號。room 是即時同步的房間名稱：用 Google 建立的帳號沿用 Google 的 sub
//   （和舊版 App 同一間，舊版和新版之間可以繼續同步）；用 Apple 建立的是 acct:<帳號 ID>。
//   key_id 是目前加密金鑰的指紋（金鑰本身伺服器沒有，也解不開任何內容）。
// - identities：綁定的登入方式（google / apple），一個登入方式只能屬於一個帳號。
// - sessions：每台裝置的長效 token（只存雜湊）。
// - codes：Apple 網頁登入完成後換 token 的一次性代碼（只存雜湊，5 分鐘）。
// - key_requests：新裝置請求加密金鑰，等已登入的裝置核准。
// - purchases：購買紀錄（商店、交易編號、商品、美元標價、是否退款），用來算累計消費與會員等級。
// - kv：頻率限制。

import { CODE_TTL_MS, KEY_REQUESTS_MAX, KEY_REQUEST_TTL_MS, PRODUCTS, newAccountId, randomToken, sha256hex } from './account-core.js';

const DAY = 86_400_000;
/** 長效 token 多久沒用就失效 */
const SESSION_IDLE_MS = 180 * DAY;

export class AccountStore {
  /** @param {{ exec(query: string, ...params: unknown[]): { toArray(): any[] } }} sql */
  constructor(sql) {
    this.sql = sql;
    sql.exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY, created INTEGER NOT NULL, room TEXT NOT NULL,
        key_id TEXT NOT NULL DEFAULT '', key_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS identities (
        provider TEXT NOT NULL, sub TEXT NOT NULL, account TEXT NOT NULL, email TEXT NOT NULL DEFAULT '',
        linked INTEGER NOT NULL, apple_refresh TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (provider, sub)
      );
      CREATE INDEX IF NOT EXISTS identities_account ON identities (account);
      CREATE TABLE IF NOT EXISTS sessions (
        hash TEXT PRIMARY KEY, account TEXT NOT NULL, device TEXT NOT NULL, created INTEGER NOT NULL, used INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sessions_account ON sessions (account);
      CREATE TABLE IF NOT EXISTS codes (hash TEXT PRIMARY KEY, account TEXT NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS key_requests (
        id TEXT PRIMARY KEY, account TEXT NOT NULL, device TEXT NOT NULL, name TEXT NOT NULL, platform TEXT NOT NULL,
        pub TEXT NOT NULL, created INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
        grant_pub TEXT NOT NULL DEFAULT '', sealed TEXT NOT NULL DEFAULT '', by TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS key_requests_account ON key_requests (account, created);
      CREATE TABLE IF NOT EXISTS purchases (
        store TEXT NOT NULL, tx TEXT NOT NULL, account TEXT NOT NULL, product TEXT NOT NULL,
        cents INTEGER NOT NULL, at INTEGER NOT NULL, refunded INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (store, tx)
      );
      CREATE INDEX IF NOT EXISTS purchases_account ON purchases (account);
      CREATE TABLE IF NOT EXISTS purchase_tokens (
        store TEXT NOT NULL, token TEXT NOT NULL, account TEXT NOT NULL, product TEXT NOT NULL,
        PRIMARY KEY (store, token)
      );
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    `);
  }

  rows(query, ...params) {
    return this.sql.exec(query, ...params).toArray();
  }

  row(query, ...params) {
    return this.rows(query, ...params)[0] ?? null;
  }

  run(query, ...params) {
    this.sql.exec(query, ...params);
  }

  /* ---------------- 帳號與登入方式 ---------------- */

  account(id) {
    return this.row('SELECT * FROM accounts WHERE id = ?', id);
  }

  identities(account) {
    return this.rows('SELECT provider, email FROM identities WHERE account = ? ORDER BY linked', account);
  }

  identity(provider, sub) {
    return this.row('SELECT * FROM identities WHERE provider = ? AND sub = ?', provider, sub);
  }

  /**
   * 用某個登入方式登入：已經綁在某個帳號就回傳那個帳號，否則建立新帳號。
   * 回傳 { account, created }。
   */
  signIn(provider, sub, email, now = Date.now()) {
    const existing = this.identity(provider, sub);
    if (existing) {
      if (email && email !== existing.email) this.run('UPDATE identities SET email = ? WHERE provider = ? AND sub = ?', email, provider, sub);
      return { account: this.account(existing.account), created: false };
    }
    const id = newAccountId();
    const room = provider === 'google' ? sub : `acct:${id}`;
    this.run('INSERT INTO accounts (id, created, room) VALUES (?, ?, ?)', id, now, room);
    this.run('INSERT INTO identities (provider, sub, account, email, linked) VALUES (?, ?, ?, ?, ?)', provider, sub, id, email ?? '', now);
    return { account: this.account(id), created: true };
  }

  /** 舊版 App 用 Google token 連即時同步時：這個 Google 帳號現在在哪個房間（還沒建立帳號就用 sub）。 */
  roomForGoogle(sub) {
    const i = this.identity('google', sub);
    return (i && this.account(i.account)?.room) || sub;
  }

  /**
   * 把另一個登入方式綁到帳號上。
   * 回傳 'ok'、'already'（已經綁在這個帳號）、'linked_elsewhere'（屬於另一個帳號）、
   * 'has_provider'（這個帳號已經綁了另一個同類型的帳號，要先解除）。
   */
  link(account, provider, sub, email, now = Date.now()) {
    const existing = this.identity(provider, sub);
    if (existing) return existing.account === account ? 'already' : 'linked_elsewhere';
    if (this.row('SELECT 1 AS x FROM identities WHERE account = ? AND provider = ?', account, provider)) return 'has_provider';
    this.run('INSERT INTO identities (provider, sub, account, email, linked) VALUES (?, ?, ?, ?, ?)', provider, sub, account, email ?? '', now);
    return 'ok';
  }

  /** 解除綁定；至少要留一個登入方式。回傳 'ok'、'last'、'none'。 */
  unlink(account, provider) {
    const mine = this.rows('SELECT provider FROM identities WHERE account = ?', account);
    if (!mine.some((i) => i.provider === provider)) return 'none';
    if (mine.length <= 1) return 'last';
    this.run('DELETE FROM identities WHERE account = ? AND provider = ?', account, provider);
    return 'ok';
  }

  /** Apple 的 refresh token（只用在刪除帳號時向 Apple 撤銷授權）。 */
  setAppleRefresh(sub, token) {
    this.run("UPDATE identities SET apple_refresh = ? WHERE provider = 'apple' AND sub = ?", token, sub);
  }

  /** 刪除帳號與所有資料。回傳要撤銷的 Apple refresh token 與房間名稱。 */
  deleteAccount(account) {
    const acc = this.account(account);
    if (!acc) return null;
    const apple = this.rows("SELECT apple_refresh FROM identities WHERE account = ? AND provider = 'apple' AND apple_refresh != ''", account).map(
      (r) => r.apple_refresh,
    );
    for (const table of ['identities', 'sessions', 'codes', 'key_requests', 'purchases', 'purchase_tokens']) this.run(`DELETE FROM ${table} WHERE account = ?`, account);
    this.run('DELETE FROM accounts WHERE id = ?', account);
    return { room: acc.room, apple };
  }

  /* ---------------- 長效 token 與一次性代碼 ---------------- */

  async newSession(account, device, now = Date.now()) {
    const token = randomToken();
    this.run('INSERT INTO sessions (hash, account, device, created, used) VALUES (?, ?, ?, ?, ?)', await sha256hex(token), account, device, now, now);
    return token;
  }

  /** 長效 token 換存取 token。回傳 { account, device } 或 null（失效或帳號已刪除）。 */
  async useSession(token, now = Date.now()) {
    if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
    const hash = await sha256hex(token);
    const s = this.row('SELECT * FROM sessions WHERE hash = ?', hash);
    if (!s) return null;
    if (now - s.used > SESSION_IDLE_MS || !this.account(s.account)) {
      this.run('DELETE FROM sessions WHERE hash = ?', hash);
      return null;
    }
    // 一天最多更新一次「最後使用」，減少寫入
    if (now - s.used > DAY) this.run('UPDATE sessions SET used = ? WHERE hash = ?', now, hash);
    return { account: s.account, device: s.device };
  }

  async dropSession(token) {
    if (typeof token !== 'string' || !token) return;
    this.run('DELETE FROM sessions WHERE hash = ?', await sha256hex(token));
  }

  async newCode(account, now = Date.now()) {
    const code = randomToken(24);
    this.run('DELETE FROM codes WHERE created < ?', now - CODE_TTL_MS);
    this.run('INSERT INTO codes (hash, account, created) VALUES (?, ?, ?)', await sha256hex(code), account, now);
    return code;
  }

  /** 一次性代碼：用過就刪。回傳帳號 ID 或 null。 */
  async takeCode(code, now = Date.now()) {
    if (typeof code !== 'string' || code.length < 20 || code.length > 100) return null;
    const hash = await sha256hex(code);
    const c = this.row('SELECT * FROM codes WHERE hash = ?', hash);
    if (!c) return null;
    this.run('DELETE FROM codes WHERE hash = ?', hash);
    return now - c.created <= CODE_TTL_MS && this.account(c.account) ? c.account : null;
  }

  /* ---------------- 加密金鑰 ---------------- */

  /**
   * 記錄帳號目前的金鑰指紋。還沒有指紋就直接記；不一樣時要 force（使用者確認重設，或 Google Drive 上的金鑰）。
   * 回傳 { ok, keyId }：ok 為 false 時 keyId 是伺服器上目前的指紋。
   */
  setKey(account, keyId, force, now = Date.now()) {
    const acc = this.account(account);
    if (!acc) return { ok: false, keyId: null };
    if (acc.key_id && acc.key_id !== keyId && !force) return { ok: false, keyId: acc.key_id };
    if (acc.key_id !== keyId) {
      this.run('UPDATE accounts SET key_id = ?, key_at = ? WHERE id = ?', keyId, now, account);
      // 換了金鑰：還沒處理的請求都作廢（核准時會用舊金鑰）
      this.run("UPDATE key_requests SET status = 'expired' WHERE account = ? AND status = 'pending'", account);
    }
    return { ok: true, keyId };
  }

  expireKeyRequests(now = Date.now()) {
    this.run("UPDATE key_requests SET status = 'expired' WHERE status = 'pending' AND created < ?", now - KEY_REQUEST_TTL_MS);
    this.run('DELETE FROM key_requests WHERE created < ?', now - DAY);
  }

  /** 新裝置請求金鑰。同一台裝置重新請求時取代舊的。回傳 { ok, id } 或 { ok: false, error }。 */
  addKeyRequest(account, r, now = Date.now()) {
    this.expireKeyRequests(now);
    this.run("UPDATE key_requests SET status = 'expired' WHERE account = ? AND device = ? AND status = 'pending'", account, r.device);
    const pending = this.row("SELECT COUNT(*) AS n FROM key_requests WHERE account = ? AND status = 'pending'", account).n;
    if (pending >= KEY_REQUESTS_MAX) return { ok: false, error: 'too_many' };
    const id = randomToken(12);
    this.run(
      'INSERT INTO key_requests (id, account, device, name, platform, pub, created) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id,
      account,
      r.device,
      r.name,
      r.platform,
      r.pub,
      now,
    );
    return { ok: true, id };
  }

  /** 等待核准的請求（給已登入的裝置顯示）。 */
  pendingKeyRequests(account, now = Date.now()) {
    this.expireKeyRequests(now);
    return this.rows(
      "SELECT id, device, name, platform, pub, created FROM key_requests WHERE account = ? AND status = 'pending' ORDER BY created",
      account,
    );
  }

  /** 新裝置查自己的請求。 */
  keyRequest(account, id, now = Date.now()) {
    this.expireKeyRequests(now);
    const r = this.row('SELECT * FROM key_requests WHERE id = ? AND account = ?', id, account);
    if (!r) return null;
    return r.status === 'granted' ? { status: r.status, pub: r.grant_pub, sealed: r.sealed, by: r.by } : { status: r.status };
  }

  /** 核准（附上加密後的金鑰）或拒絕。只有還在等待中的才能處理。 */
  answerKeyRequest(account, id, grant, now = Date.now()) {
    this.expireKeyRequests(now);
    const r = this.row("SELECT * FROM key_requests WHERE id = ? AND account = ? AND status = 'pending'", id, account);
    if (!r) return false;
    if (grant) {
      if (grant.device === r.device) return false;
      this.run("UPDATE key_requests SET status = 'granted', grant_pub = ?, sealed = ?, by = ? WHERE id = ?", grant.pub, grant.sealed, grant.device, id);
    } else {
      this.run("UPDATE key_requests SET status = 'denied' WHERE id = ?", id);
    }
    return true;
  }

  /* ---------------- 購買與會員等級 ---------------- */

  /**
   * 記一筆已經向商店確認過的購買。同一筆交易只算一次（重送、還原購買都不會重複）。
   * 回傳 'ok'、'duplicate'、'other_account'（這筆交易已經記在別的帳號）或 'unknown_product'。
   */
  recordPurchase(account, { store, tx, product, at }) {
    const cents = PRODUCTS[product];
    if (!cents) return 'unknown_product';
    const existing = this.row('SELECT account FROM purchases WHERE store = ? AND tx = ?', store, tx);
    if (existing) return existing.account === account ? 'duplicate' : 'other_account';
    this.run('INSERT INTO purchases (store, tx, account, product, cents, at) VALUES (?, ?, ?, ?, ?, ?)', store, tx, account, product, cents, at);
    return 'ok';
  }

  /** 記住訂閱的購買憑證屬於哪個帳號（續訂通知只帶憑證）。存的是雜湊。 */
  async rememberToken(store, token, account, product) {
    this.run(
      'INSERT INTO purchase_tokens (store, token, account, product) VALUES (?, ?, ?, ?) ON CONFLICT (store, token) DO NOTHING',
      store,
      await sha256hex(token),
      account,
      product,
    );
  }

  async tokenOwner(store, token) {
    return this.row('SELECT account, product FROM purchase_tokens WHERE store = ? AND token = ?', store, await sha256hex(token));
  }

  /** 商店通知退款：這筆不再計入。 */
  refundPurchase(store, tx) {
    this.run('UPDATE purchases SET refunded = 1 WHERE store = ? AND tx = ?', store, tx);
  }

  /** 累計消費（美分，扣掉退款）。 */
  spent(account) {
    return this.row('SELECT COALESCE(SUM(cents), 0) AS c FROM purchases WHERE account = ? AND refunded = 0', account).c;
  }

  /* ---------------- 頻率限制 ---------------- */

  /** 在 window 內超過 limit 次就回傳 true（同時記一次）。 */
  limited(key, limit, windowMs, now = Date.now()) {
    const row = this.row('SELECT v FROM kv WHERE k = ?', key);
    let state = row ? JSON.parse(row.v) : null;
    if (!state || now - state.start >= windowMs) state = { start: now, n: 0 };
    state.n += 1;
    this.run('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v', key, JSON.stringify(state));
    return state.n > limit;
  }

  /** 定期清理過期的資料。 */
  cleanup(now = Date.now()) {
    this.expireKeyRequests(now);
    this.run('DELETE FROM codes WHERE created < ?', now - CODE_TTL_MS);
    this.run('DELETE FROM sessions WHERE used < ?', now - SESSION_IDLE_MS);
    this.run('DELETE FROM kv WHERE k LIKE ? ', 'rl:%');
  }
}

/**
 * Worker 透過 Durable Object 呼叫的方法（accounts.js 逐一轉給這裡）。
 * 回傳值都是普通物件，可以跨 RPC 傳遞；測試直接拿這個類別當成 Durable Object 的替身。
 */
export class AccountService {
  /** @param {AccountStore} store */
  constructor(store) {
    this.store = store;
  }

  view(id) {
    const acc = this.store.account(id);
    return acc ? { acc, identities: this.store.identities(id), spent: this.store.spent(id) } : null;
  }

  recordPurchase(account, purchase) {
    return this.store.recordPurchase(account, purchase);
  }

  refundPurchase(store, tx) {
    this.store.refundPurchase(store, tx);
  }

  rememberToken(store, token, account, product) {
    return this.store.rememberToken(store, token, account, product);
  }

  tokenOwner(store, token) {
    return this.store.tokenOwner(store, token);
  }

  signIn(provider, sub, email) {
    const { account, created } = this.store.signIn(provider, sub, email);
    return { id: account.id, room: account.room, created };
  }

  roomForGoogle(sub) {
    return this.store.roomForGoogle(sub);
  }

  link(account, provider, sub, email) {
    return this.store.link(account, provider, sub, email);
  }

  unlink(account, provider) {
    return this.store.unlink(account, provider);
  }

  setAppleRefresh(sub, token) {
    this.store.setAppleRefresh(sub, token);
  }

  deleteAccount(account) {
    return this.store.deleteAccount(account);
  }

  newSession(account, device) {
    return this.store.newSession(account, device);
  }

  async useSession(token) {
    const s = await this.store.useSession(token);
    return s ? { ...s, room: this.store.account(s.account).room } : null;
  }

  dropSession(token) {
    return this.store.dropSession(token);
  }

  newCode(account) {
    return this.store.newCode(account);
  }

  takeCode(code) {
    return this.store.takeCode(code);
  }

  setKey(account, keyId, force) {
    return this.store.setKey(account, keyId, force);
  }

  addKeyRequest(account, request) {
    return this.store.addKeyRequest(account, request);
  }

  pendingKeyRequests(account) {
    return this.store.pendingKeyRequests(account);
  }

  keyRequest(account, id) {
    return this.store.keyRequest(account, id);
  }

  answerKeyRequest(account, id, grant) {
    return this.store.answerKeyRequest(account, id, grant);
  }

  limited(key, limit, windowMs) {
    return this.store.limited(key, limit, windowMs);
  }
}
