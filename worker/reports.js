// 錯誤回報的資料庫：一個 Durable Object（SQLite），全站共用一個實例。
// - issues：同一種錯誤（平台＋類型＋代碼）合併成一列，記錄次數與公開狀態。
// - reports：每一則報告（日誌、簡述、email），保留 90 天。
// - kv：頻率限制、寄信計數、待寄摘要。
// 寄信用 Cloudflare Email Routing 的 send_email 綁定（MAIL）；還沒設定時照常收報告，只是不寄信。

import { DurableObject } from 'cloudflare:workers';
import { EmailMessage } from 'cloudflare:email';
import { RATE, STATUSES, bump, digestMail, mime, reportMail, signature, title } from './reports-core.js';

const KEEP_MS = 90 * 24 * 3600_000;
const HOUR = 3_600_000;
const DIGEST_MAX = 200;

export class Reports extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS issues (
        sig TEXT PRIMARY KEY, platform TEXT NOT NULL, kind TEXT NOT NULL, code TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'hidden', count INTEGER NOT NULL DEFAULT 0,
        first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, last_version TEXT NOT NULL DEFAULT '',
        unread INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS reports (
        id INTEGER PRIMARY KEY AUTOINCREMENT, sig TEXT NOT NULL, at INTEGER NOT NULL,
        platform TEXT, kind TEXT, code TEXT, version TEXT, os TEXT, device TEXT, email TEXT,
        description TEXT, message TEXT, log TEXT, lang TEXT
      );
      CREATE INDEX IF NOT EXISTS reports_sig ON reports (sig, at);
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    `);
  }

  get(k) {
    const row = this.sql.exec('SELECT v FROM kv WHERE k = ?', k).toArray()[0];
    return row ? JSON.parse(row.v) : null;
  }

  put(k, v) {
    this.sql.exec('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v', k, JSON.stringify(v));
  }

  /** 頻率限制：超過就回傳 true（同時記一次）。 */
  limited(key, limit, now) {
    const { next, over } = bump(this.get(key), now, limit);
    this.put(key, next);
    return over;
  }

  /**
   * 收一則報告（已由 parseReport 檢查過）。ip 是雜湊過的來源 IP。
   * 回傳 { ok: true, id } 或 { ok: false, error: 'rate' }。
   */
  async addReport(r, ip, now = Date.now()) {
    if (this.limited(`d:${r.device}`, RATE.perDevice, now) || (ip && this.limited(`i:${ip}`, RATE.perIp, now))) {
      return { ok: false, error: 'rate' };
    }
    const sig = signature(r);
    const existing = this.sql.exec('SELECT status FROM issues WHERE sig = ?', sig).toArray()[0];
    if (existing) {
      this.sql.exec(
        'UPDATE issues SET count = count + 1, last_at = ?, last_version = ?, unread = unread + 1 WHERE sig = ?',
        now,
        r.version,
        sig,
      );
    } else {
      this.sql.exec(
        `INSERT INTO issues (sig, platform, kind, code, status, count, first_at, last_at, last_version, unread)
         VALUES (?, ?, ?, ?, 'hidden', 1, ?, ?, ?, 1)`,
        sig,
        r.platform,
        r.kind,
        r.code,
        now,
        now,
        r.version,
      );
    }
    const id = this.sql
      .exec(
        `INSERT INTO reports (sig, at, platform, kind, code, version, os, device, email, description, message, log, lang)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        sig,
        now,
        r.platform,
        r.kind,
        r.code,
        r.version,
        r.os,
        r.device,
        r.email,
        r.description,
        r.message,
        r.log,
        r.lang,
      )
      .one().id;
    await this.notify(r, id, !existing, now);
    await this.ensureAlarm(now);
    return { ok: true, id };
  }

  mailReady() {
    return Boolean(this.env.MAIL && this.env.REPORT_TO && this.from());
  }

  /** 寄件地址：要在開了 Email Routing 的網域底下；沒設定 MAIL_FROM 就用 dreamsworld.top。 */
  from() {
    return String(this.env.MAIL_FROM || 'copyc-reports@dreamsworld.top').trim();
  }

  adminUrl() {
    return `${String(this.env.SITE_URL || 'https://www.copyc.app.dreamsworld.top').replace(/\/$/, '')}/admin/`;
  }

  async send({ subject, text, replyTo, id }) {
    const raw = mime({
      from: this.from(),
      fromName: 'CopyC 錯誤回報',
      to: this.env.REPORT_TO,
      replyTo,
      subject,
      text,
      id,
    });
    try {
      await this.env.MAIL.send(new EmailMessage(this.from(), this.env.REPORT_TO, raw));
      this.put('mail_error', null);
    } catch (e) {
      this.put('mail_error', { at: Date.now(), message: String(e?.message ?? e).slice(0, 300) });
    }
  }

  /** 每則報告寄一封；一小時超過上限的，記下來之後合成一封摘要。 */
  async notify(r, id, isNew, now) {
    if (!this.mailReady()) return;
    const { next, over } = bump(this.get('mail'), now, RATE.mailPerHour);
    this.put('mail', next);
    if (over) {
      const digest = this.get('digest') ?? [];
      if (digest.length < DIGEST_MAX) {
        digest.push({ platform: r.platform, kind: r.kind, code: r.code, version: r.version, email: r.email });
        this.put('digest', digest);
      }
      return;
    }
    const m = reportMail(r, { id, adminUrl: this.adminUrl(), isNew });
    await this.send({ ...m, replyTo: r.email || undefined, id: `report-${id}-${now}` });
  }

  /** 下一個整點寄摘要；每天清一次過期的報告與頻率紀錄。 */
  async ensureAlarm(now) {
    const want = (this.get('digest') ?? []).length ? Math.floor(now / HOUR) * HOUR + HOUR + 5_000 : now + 24 * HOUR;
    const current = await this.ctx.storage.getAlarm();
    if (current == null || current > want) await this.ctx.storage.setAlarm(want);
  }

  async alarm() {
    const now = Date.now();
    const digest = this.get('digest') ?? [];
    if (digest.length && this.mailReady()) {
      this.put('digest', []);
      await this.send({ ...digestMail(digest, { adminUrl: this.adminUrl() }), id: `digest-${now}` });
    }
    this.sql.exec('DELETE FROM reports WHERE at < ?', now - KEEP_MS);
    const hour = Math.floor(now / HOUR) * HOUR;
    for (const row of this.sql.exec("SELECT k, v FROM kv WHERE k LIKE 'd:%' OR k LIKE 'i:%'").toArray()) {
      if (JSON.parse(row.v).start < hour) this.sql.exec('DELETE FROM kv WHERE k = ?', row.k);
    }
    await this.ctx.storage.setAlarm(now + 24 * HOUR);
  }

  /* ---------------- 公開頁 ---------------- */

  publicIssues() {
    return this.sql
      .exec(
        `SELECT platform, kind, code, status, count, first_at, last_at, last_version FROM issues
         WHERE status != 'hidden' ORDER BY status = 'fixed', last_at DESC LIMIT 300`,
      )
      .toArray()
      .map((i) => ({
        title: { 'zh-Hant': title(i.platform, i.kind, i.code, 'zh-Hant'), en: title(i.platform, i.kind, i.code, 'en') },
        platform: i.platform,
        status: i.status,
        count: i.count,
        firstAt: i.first_at,
        lastAt: i.last_at,
        version: i.last_version,
      }));
  }

  /* ---------------- 後台 ---------------- */

  adminOverview() {
    const issues = this.sql
      .exec('SELECT * FROM issues ORDER BY unread > 0 DESC, last_at DESC LIMIT 1000')
      .toArray()
      .map((i) => ({ ...i, title: title(i.platform, i.kind, i.code) }));
    return {
      issues,
      mail: { ready: this.mailReady(), error: this.get('mail_error'), pendingDigest: (this.get('digest') ?? []).length },
    };
  }

  adminReports(sig) {
    return this.sql
      .exec(
        `SELECT id, at, version, os, device, email, description, message, length(log) AS log_size
         FROM reports WHERE sig = ? ORDER BY at DESC LIMIT 200`,
        sig,
      )
      .toArray();
  }

  adminReport(id) {
    return this.sql.exec('SELECT * FROM reports WHERE id = ?', Number(id)).toArray()[0] ?? null;
  }

  setStatus(sig, status) {
    if (!STATUSES.includes(status)) return false;
    return this.sql.exec('UPDATE issues SET status = ?, unread = 0 WHERE sig = ?', status, sig).rowsWritten > 0;
  }

  markRead(sig) {
    this.sql.exec('UPDATE issues SET unread = 0 WHERE sig = ?', sig);
    return true;
  }

  deleteIssue(sig) {
    this.sql.exec('DELETE FROM reports WHERE sig = ?', sig);
    return this.sql.exec('DELETE FROM issues WHERE sig = ?', sig).rowsWritten > 0;
  }
}
