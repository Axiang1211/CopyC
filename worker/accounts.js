// CopyC 帳號的資料庫：一個 Durable Object（SQLite），全站共用一個實例。
// 邏輯都在 account-store.js（可以在 Node 測），這裡只把方法開放給 Worker 呼叫（RPC），並每天清理一次過期資料。

import { DurableObject } from 'cloudflare:workers';
import { AccountService, AccountStore } from './account-store.js';

const DAY = 86_400_000;

export class Accounts extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.svc = new AccountService(new AccountStore(ctx.storage.sql));
  }

  async alarm() {
    this.svc.store.cleanup();
    await this.ctx.storage.setAlarm(Date.now() + DAY);
  }

  async signIn(provider, sub, email) {
    if ((await this.ctx.storage.getAlarm()) == null) await this.ctx.storage.setAlarm(Date.now() + DAY);
    return this.svc.signIn(provider, sub, email);
  }

  view(id) {
    return this.svc.view(id);
  }
  roomForGoogle(sub) {
    return this.svc.roomForGoogle(sub);
  }
  link(account, provider, sub, email) {
    return this.svc.link(account, provider, sub, email);
  }
  unlink(account, provider) {
    return this.svc.unlink(account, provider);
  }
  setAppleRefresh(sub, token) {
    return this.svc.setAppleRefresh(sub, token);
  }
  deleteAccount(account) {
    return this.svc.deleteAccount(account);
  }
  newSession(account, device) {
    return this.svc.newSession(account, device);
  }
  useSession(token) {
    return this.svc.useSession(token);
  }
  dropSession(token) {
    return this.svc.dropSession(token);
  }
  newCode(account) {
    return this.svc.newCode(account);
  }
  takeCode(code) {
    return this.svc.takeCode(code);
  }
  setKey(account, keyId, force) {
    return this.svc.setKey(account, keyId, force);
  }
  addKeyRequest(account, request) {
    return this.svc.addKeyRequest(account, request);
  }
  pendingKeyRequests(account) {
    return this.svc.pendingKeyRequests(account);
  }
  keyRequest(account, id) {
    return this.svc.keyRequest(account, id);
  }
  answerKeyRequest(account, id, grant) {
    return this.svc.answerKeyRequest(account, id, grant);
  }
  recordPurchase(account, purchase) {
    return this.svc.recordPurchase(account, purchase);
  }
  refundPurchase(store, tx) {
    return this.svc.refundPurchase(store, tx);
  }
  rememberToken(store, token, account, product) {
    return this.svc.rememberToken(store, token, account, product);
  }
  tokenOwner(store, token) {
    return this.svc.tokenOwner(store, token);
  }
  limited(key, limit, windowMs) {
    return this.svc.limited(key, limit, windowMs);
  }
}
