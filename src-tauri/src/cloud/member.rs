//! CopyC 帳號（可以綁定 Google 與 Apple）與加密金鑰交接。
//!
//! - 用 Google 登入：和以前一樣，金鑰放在使用者自己的 Google Drive；伺服器開放帳號功能後，
//!   背景會自動建立（或登入）CopyC 帳號，舊版和新版之間照常同步。
//! - 用 Apple 登入（這台沒有 Google）：沒有 Drive，所以歷史備份與跨網路傳檔停用；
//!   金鑰由另一台已登入的裝置核准後交給這台（見 [`super::handover`]）。帳號裡第一台裝置自己產生金鑰。
//! - 有 Google Drive 的裝置以 Drive 上的金鑰為準，並把指紋告訴伺服器；只用 Apple 的裝置發現指紋不同時，
//!   會丟掉舊金鑰、重新請求核准。

use super::{
    account::{self, AccountInfo, ApiError},
    auth, handover, Account, Cloud, CloudError,
};
use super::crypto::Key;
use crate::state::now_ms;
use parking_lot::Mutex;
use serde::Serialize;
use std::{
    collections::HashSet,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};

/// 等待核准時多久問一次
const POLL: Duration = Duration::from_secs(4);
/// 平常多久檢查一次帳號（金鑰指紋、其他裝置的請求）
const EVERY: Duration = Duration::from_secs(5 * 60);
/// 請求在伺服器上 15 分鐘失效；早一點重新請求
const REQUEST_LIFETIME: Duration = Duration::from_secs(14 * 60);
/// 舊的 Google 帳號：伺服器還沒開放帳號功能時，隔這麼久再試
const UPGRADE_RETRY: Duration = Duration::from_secs(6 * 60 * 60);

impl From<ApiError> for CloudError {
    fn from(e: ApiError) -> Self {
        match e {
            ApiError::Unavailable => CloudError::Unavailable,
            ApiError::SignedOut => CloudError::SignedOut,
            ApiError::Conflict(code) if code == "linked_elsewhere" => CloudError::LinkedElsewhere,
            ApiError::Conflict(code) if code == "last" => CloudError::LastIdentity,
            ApiError::Conflict(_) => CloudError::SignInFailed,
            ApiError::RateLimited => CloudError::RateLimited,
            ApiError::Network => CloudError::Network,
        }
    }
}

/// CopyC 的存取 token（一小時）。
pub struct Access {
    token: String,
    exp: u64,
}

/// 設定頁顯示的金鑰狀態。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum KeyView {
    #[default]
    Unknown,
    Ready,
    /// 等另一台裝置核准；code 是兩台都會顯示的驗證碼
    Waiting { code: String },
    /// 另一台裝置拒絕了
    Denied,
}

/// 其他裝置請求金鑰，等這台核准。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Approval {
    pub id: String,
    pub name: String,
    pub platform: String,
    /// 和對方畫面上一樣的 6 位數驗證碼
    pub code: String,
    #[serde(skip)]
    public: String,
}

struct Pending {
    req: handover::Request,
    id: String,
    since: Instant,
}

#[derive(Default)]
pub struct State {
    key: Mutex<KeyView>,
    pending: Mutex<Option<Pending>>,
    approvals: Mutex<Vec<Approval>>,
    /// 已經為哪些請求打開過設定視窗（同一個請求只打開一次）
    shown: Mutex<HashSet<String>>,
    /// 舊的 Google 帳號上次嘗試升級成 CopyC 帳號的時間
    upgrade_tried: Mutex<Option<Instant>>,
}

impl State {
    pub fn view(&self) -> KeyView {
        self.key.lock().clone()
    }

    pub fn approvals(&self) -> Vec<Approval> {
        self.approvals.lock().clone()
    }

    pub fn reset(&self) {
        *self.key.lock() = KeyView::Unknown;
        *self.pending.lock() = None;
        self.approvals.lock().clear();
        *self.upgrade_tried.lock() = None;
    }
}

impl Cloud {
    /// 這台裝置登入了 CopyC 帳號（有長效 token）。
    pub(super) fn has_copyc(&self) -> bool {
        self.account.lock().as_ref().is_some_and(|a| a.id.is_some())
            && auth::store::load_from(auth::store::SESSION, &self.dir).is_some()
    }

    /// Google 的授權失效了，但還有 CopyC 帳號：這台改成「只用 Apple」，Drive 功能停用，金鑰保留。
    pub(super) fn drop_google(&self) {
        auth::store::delete(&self.dir);
        if let Some(a) = self.account.lock().as_mut() {
            a.google = false;
            a.sub.clear();
        }
        self.save_account();
        if let Ok(mut s) = self.session.try_lock() {
            *s = None;
        }
        self.set_signed_in(true);
        self.changed();
    }

    /// CopyC 的存取 token；快過期就用長效 token 換新的（順便更新帳號資料）。
    /// 沒有 CopyC 帳號（舊的只用 Google 的登入）回傳 Unavailable。
    pub(super) async fn copyc_access(&self) -> Result<String, CloudError> {
        let mut guard = self.copyc.lock().await;
        if let Some(a) = guard.as_ref().filter(|a| a.exp > now_ms() + 60_000) {
            return Ok(a.token.clone());
        }
        if self.account.lock().as_ref().is_none_or(|a| a.id.is_none()) {
            return Err(CloudError::Unavailable);
        }
        let refresh = auth::store::load_from(auth::store::SESSION, &self.dir).ok_or(CloudError::Unavailable)?;
        match account::refresh(&self.http, &refresh).await {
            Ok(s) => {
                let token = s.access.clone();
                *guard = Some(Access { token: token.clone(), exp: now_ms() + s.expires_in * 1000 });
                drop(guard);
                self.apply_account(s.account);
                Ok(token)
            }
            Err(ApiError::SignedOut) => {
                // 帳號在另一台裝置被刪除，或這台被登出：整個登出
                drop(guard);
                self.forget();
                self.update(|rt| rt.error = Some(CloudError::SignedOut));
                Err(CloudError::SignedOut)
            }
            Err(e) => Err(e.into()),
        }
    }

    /// 伺服器給的帳號資料：綁了哪些登入方式、金鑰指紋。
    pub(super) fn apply_account(&self, info: AccountInfo) {
        let key_changed;
        {
            let mut guard = self.account.lock();
            let Some(a) = guard.as_mut() else { return };
            key_changed = a.key_id.is_some() && info.key_id.is_some() && a.key_id != info.key_id;
            a.id = Some(info.id.clone());
            if let Some(email) = info.email() {
                a.email = email;
            }
            a.identities = info.identities;
            a.key_id = info.key_id;
            a.tier = info.tier;
            a.spent_cents = info.spent_cents;
        }
        self.save_account();
        if key_changed && !self.config.borrow().drive {
            // 帳號換了金鑰：這台的舊金鑰不能再用，重新請求核准
            if self.local_key().is_none() {
                *self.key.lock() = None;
                self.account_now.notify_one();
            }
        }
        self.changed();
    }

    /// 用 Google 登入後，同時登入 CopyC 帳號（第一次會建立）。伺服器還沒開放時什麼都不做。
    pub(super) async fn copyc_with_google(&self, id_token: &str) {
        if id_token.is_empty() {
            return;
        }
        let Ok(s) = account::sign_in_google(&self.http, id_token, &self.device_id).await else { return };
        let Some(refresh) = s.refresh.clone() else { return };
        if !auth::store::save_in(auth::store::SESSION, &self.dir, &refresh) {
            return;
        }
        *self.copyc.lock().await = Some(Access { token: s.access.clone(), exp: now_ms() + s.expires_in * 1000 });
        if let Some(a) = self.account.lock().as_mut() {
            a.id = Some(s.account.id.clone());
        }
        self.apply_account(s.account);
    }

    /* ---------------- 用 Apple 登入、綁定、解除、刪除 ---------------- */

    /// 伺服器開通「用 Apple 登入」了沒；還沒開通時畫面上不顯示 Apple 的按鈕。
    pub async fn apple_available(&self) -> bool {
        account::apple_available(&self.http).await.unwrap_or(false)
    }

    /// 用 Apple 登入；已經登入時是「綁定 Apple」到同一個帳號。
    pub async fn sign_in_apple(&self, page: &str) -> Result<(), CloudError> {
        {
            let mut rt = self.runtime.lock();
            if rt.busy {
                return Err(CloudError::Busy);
            }
            rt.busy = true;
            rt.error = None;
        }
        self.changed();
        let result = self.sign_in_apple_inner(page).await;
        self.update(|rt| {
            rt.busy = false;
            rt.error = result.err().filter(|e| *e != CloudError::Cancelled);
        });
        result
    }

    async fn sign_in_apple_inner(&self, page: &str) -> Result<(), CloudError> {
        if !account::apple_available(&self.http).await.unwrap_or(false) {
            return Err(CloudError::AppleUnavailable);
        }
        let signed_in = self.account.lock().is_some();
        let ticket = if signed_in {
            // 舊的只用 Google 的登入：伺服器還沒開放帳號功能前不能綁 Apple
            let access = self.copyc_access().await?;
            Some(account::link_ticket(&self.http, &access).await?)
        } else {
            None
        };
        let code = auth::apple_code(ticket.as_deref(), page).await.map_err(|e| match e.as_str() {
            "cancelled" => CloudError::Cancelled,
            "linked_elsewhere" => CloudError::LinkedElsewhere,
            "network" | "upstream" => CloudError::Network,
            _ => CloudError::SignInFailed,
        })?;
        let s = account::exchange(&self.http, &code, &self.device_id).await?;
        let refresh = s.refresh.clone().ok_or(CloudError::Network)?;
        if let Some(old) = auth::store::load_from(auth::store::SESSION, &self.dir) {
            account::sign_out(&self.http, &old).await;
        }
        if !auth::store::save_in(auth::store::SESSION, &self.dir, &refresh) {
            return Err(CloudError::Network);
        }
        *self.copyc.lock().await = Some(Access { token: s.access.clone(), exp: now_ms() + s.expires_in * 1000 });
        if !signed_in {
            *self.key.lock() = None;
            *self.account.lock() = Some(Account {
                email: s.account.email().unwrap_or_default(),
                sub: String::new(),
                id: Some(s.account.id.clone()),
                identities: Vec::new(),
                key_id: None,
                tier: "free".into(),
                spent_cents: 0,
                google: false,
                last_pull: String::new(),
                last_sync: None,
            });
        }
        self.apply_account(s.account);
        self.set_signed_in(true);
        self.account_now.notify_one();
        Ok(())
    }

    /// 解除綁定（帳號至少要留一種登入方式）。解除 Google 時，這台的 Google 授權也一併撤銷。
    pub async fn unlink(&self, provider: &str) -> Result<(), CloudError> {
        let access = self.copyc_access().await?;
        let info = account::unlink(&self.http, &access, provider).await?;
        self.apply_account(info);
        if provider == "google" && self.config.borrow().drive {
            if let Some(token) = auth::store::load(&self.dir) {
                auth::revoke(&self.http, &token).await;
            }
            // 金鑰保留在這台，即時同步、Wi-Fi 與藍牙照常
            if let Some(k) = self.key.lock().clone() {
                self.save_local_key(&k);
            }
            self.drop_google();
        }
        Ok(())
    }

    /// 刪除帳號：Google Drive 上的 CopyC 資料（這台有登入 Google 時）、伺服器上的帳號，然後登出。
    pub async fn delete_account(&self) -> Result<(), CloudError> {
        if self.config.borrow().drive {
            let token = self.access_token().await?;
            let drive = super::Drive { http: &self.http, token: &token };
            for f in drive.list().await? {
                drive.delete(&f.id).await?;
            }
        }
        if self.has_copyc() {
            let access = self.copyc_access().await?;
            account::delete(&self.http, &access).await?;
        }
        self.sign_out().await;
        Ok(())
    }

    /* ---------------- 金鑰 ---------------- */

    /// 這台保存的金鑰（不檢查是否還是帳號目前的金鑰）。
    pub(super) fn saved_key(&self) -> Option<Key> {
        auth::store::load_from(auth::store::KEY, &self.dir).and_then(|s| Key::from_base64(&s))
    }

    /// 這台保存的金鑰，而且和伺服器上的指紋一致（伺服器還沒有指紋時也算）。
    pub(super) fn local_key(&self) -> Option<Key> {
        let key = self.saved_key()?;
        let expected = self.account.lock().as_ref().and_then(|a| a.key_id.clone());
        match expected {
            Some(id) if id != handover::key_id(&key) => None,
            _ => Some(key),
        }
    }

    fn save_local_key(&self, key: &Key) {
        let _ = auth::store::save_in(auth::store::KEY, &self.dir, &key.to_base64());
    }

    /// 這台有了新的金鑰：即時同步、Wi-Fi 直傳、藍牙都重新開始。
    fn key_ready(&self, key: Key) {
        self.save_local_key(&key);
        *self.key.lock() = Some(key);
        *self.member.pending.lock() = None;
        *self.member.key.lock() = KeyView::Ready;
        self.relay_now.notify_one();
        self.lan_now.notify_one();
        self.changed();
    }

    /// 「沒有其他裝置可以核准」：在這台建立新的金鑰。帳號裡其他裝置之後要重新核准。
    pub async fn reset_key(&self) -> Result<(), CloudError> {
        if self.config.borrow().drive {
            // 有 Google Drive 時金鑰以 Drive 為準，不需要也不能在這裡重設
            return Ok(());
        }
        let access = self.copyc_access().await?;
        let key = Key::generate();
        let id = handover::key_id(&key);
        let now = account::set_key(&self.http, &access, &id, true).await?;
        if now != id {
            return Err(CloudError::Network);
        }
        if let Some(a) = self.account.lock().as_mut() {
            a.key_id = Some(id);
        }
        self.save_account();
        self.key_ready(key);
        Ok(())
    }

    /// 核准或拒絕另一台裝置的金鑰請求。
    pub async fn answer_request(&self, id: &str, allow: bool) -> Result<(), CloudError> {
        let Some(item) = self.member.approvals.lock().iter().find(|a| a.id == id).cloned() else { return Ok(()) };
        let access = self.copyc_access().await?;
        let grant = if allow {
            let key = self.key().await?;
            Some(handover::seal_for(&item.public, &key).ok_or(CloudError::Network)?)
        } else {
            None
        };
        // 請求已經失效或被別台處理過：當成完成
        match account::answer(&self.http, &access, id, &self.device_id, grant).await {
            Ok(()) | Err(ApiError::Unavailable) => {}
            Err(e) => return Err(e.into()),
        }
        self.member.approvals.lock().retain(|a| a.id != id);
        self.changed();
        Ok(())
    }

    /// 使用者按「重新請求」：清掉被拒絕的狀態，馬上再送一次請求。
    pub fn retry_key_request(&self) {
        *self.member.pending.lock() = None;
        *self.member.key.lock() = KeyView::Unknown;
        self.account_now.notify_one();
        self.changed();
    }

    /// 中繼送來的通知（新版伺服器才會送）：{"t":"keyreq"} 有新的金鑰請求、{"t":"key"} 帳號換了金鑰。
    /// 回傳 true 表示是通知（不是加密內容）。
    pub(super) fn relay_notice(&self, text: &str) -> bool {
        if !text.starts_with("{\"t\":") {
            return false;
        }
        let is_notice = serde_json::from_str::<serde_json::Value>(text).is_ok_and(|v| v.get("t").is_some_and(|t| t.is_string()));
        if !is_notice {
            return false;
        }
        self.account_now.notify_one();
        true
    }
}

/* ---------------- 背景工作 ---------------- */

fn cloud_drive(cloud: &Cloud) -> bool {
    cloud.config.borrow().drive
}

pub async fn run(app: AppHandle) {
    let cloud = app.state::<Cloud>();
    let mut config = cloud.config.subscribe();
    loop {
        let c = *config.borrow_and_update();
        if !c.signed_in {
            cloud.member.reset();
            if config.changed().await.is_err() {
                return;
            }
            continue;
        }
        // 舊的只用 Google 的登入：伺服器開放帳號功能後，自動建立 CopyC 帳號（不用重新登入）
        if !cloud.has_copyc() && c.drive {
            let due = cloud.member.upgrade_tried.lock().is_none_or(|t| t.elapsed() > UPGRADE_RETRY);
            if due {
                *cloud.member.upgrade_tried.lock() = Some(Instant::now());
                if let Ok(id_token) = cloud.id_token().await {
                    cloud.copyc_with_google(&id_token).await;
                }
            }
        }
        if cloud.has_copyc() {
            if let Err(e) = tick(&app, &cloud).await {
                crate::diag::log("account", &format!("check failed: {e:?}"));
            }
        } else if c.drive {
            *cloud.member.key.lock() = KeyView::Ready;
        }
        let wait = if cloud.member.pending.lock().is_some() { POLL } else { EVERY };
        tokio::select! {
            _ = tokio::time::sleep(wait) => {}
            _ = cloud.account_now.notified() => {}
            r = config.changed() => if r.is_err() { return },
        }
    }
}

/// 檢查一次：帳號資料、這台的金鑰、等待核准的請求。
async fn tick(app: &AppHandle, cloud: &Cloud) -> Result<(), CloudError> {
    let access = cloud.copyc_access().await?;
    // 等待核准中：只查請求的狀態（每幾秒一次），其他的等拿到金鑰再說
    let waiting = cloud.member.pending.lock().is_some();
    if waiting && !cloud_drive(cloud) {
        let server_key = cloud.account.lock().as_ref().and_then(|a| a.key_id.clone());
        request_key(cloud, &access, server_key.as_deref()).await?;
        cloud.changed();
        return Ok(());
    }
    let info = account::account(&cloud.http, &access).await?;
    let server_key = info.key_id.clone();
    cloud.apply_account(info);

    if cloud.config.borrow().drive {
        // 有 Google Drive：Drive 上的金鑰為準，指紋告訴伺服器
        let key = cloud.key().await?;
        let id = handover::key_id(&key);
        if server_key.as_deref() != Some(id.as_str()) {
            let now = account::set_key(&cloud.http, &access, &id, true).await?;
            if let Some(a) = cloud.account.lock().as_mut() {
                a.key_id = Some(now);
            }
            cloud.save_account();
        }
        cloud.save_local_key(&key);
        *cloud.member.key.lock() = KeyView::Ready;
    } else if let Some(key) = cloud.local_key() {
        if server_key.is_none() {
            let _ = account::set_key(&cloud.http, &access, &handover::key_id(&key), false).await?;
        }
        if cloud.key.lock().is_none() {
            cloud.key_ready(key);
        }
        *cloud.member.key.lock() = KeyView::Ready;
    } else if server_key.is_none() {
        // 帳號裡的第一台裝置：自己產生金鑰
        let key = Key::generate();
        let id = handover::key_id(&key);
        let now = account::set_key(&cloud.http, &access, &id, false).await?;
        if now == id {
            if let Some(a) = cloud.account.lock().as_mut() {
                a.key_id = Some(id);
            }
            cloud.save_account();
            cloud.key_ready(key);
        }
    } else {
        *cloud.key.lock() = None;
        request_key(cloud, &access, server_key.as_deref()).await?;
    }

    // 其他裝置的金鑰請求（這台有金鑰才能核准）
    if cloud.key.lock().is_some() {
        let mine = cloud.device_id.clone();
        let list: Vec<Approval> = account::pending_requests(&cloud.http, &access)
            .await?
            .into_iter()
            .filter(|r| r.device != mine)
            .map(|r| Approval { code: handover::verification_code(&r.r#pub), id: r.id, name: r.name, platform: r.platform, public: r.r#pub })
            .collect();
        let fresh = {
            let mut shown = cloud.member.shown.lock();
            list.iter().filter(|a| shown.insert(a.id.clone())).count()
        };
        *cloud.member.approvals.lock() = list;
        if fresh > 0 {
            // 打開偏好設定的「同步」頁，讓使用者核准
            crate::settings_window::open_at(app, "sync");
        }
    } else {
        cloud.member.approvals.lock().clear();
    }
    cloud.changed();
    Ok(())
}

/// 這台還沒有金鑰：送出請求（或檢查已送出的請求有沒有被核准）。
async fn request_key(cloud: &Cloud, access: &str, server_key: Option<&str>) -> Result<(), CloudError> {
    let expired = cloud.member.pending.lock().as_ref().is_some_and(|p| p.since.elapsed() > REQUEST_LIFETIME);
    if expired {
        *cloud.member.pending.lock() = None;
    }
    let pending = cloud.member.pending.lock().as_ref().map(|p| p.id.clone());
    let Some(id) = pending else {
        // 上次被拒絕：等使用者按「重新請求」才再送
        if *cloud.member.key.lock() == KeyView::Denied {
            return Ok(());
        }
        let req = handover::Request::new();
        let out = account::request_key(&cloud.http, access, &cloud.device_id, &cloud.name(), crate::platform::PLATFORM, &req.public).await?;
        // 驗證碼用這台自己的公鑰算，不用伺服器回傳的：伺服器若換掉公鑰，兩邊的數字就對不起來
        *cloud.member.key.lock() = KeyView::Waiting { code: handover::verification_code(&req.public) };
        *cloud.member.pending.lock() = Some(Pending { req, id: out.id, since: Instant::now() });
        return Ok(());
    };
    let state = match account::key_request(&cloud.http, access, &id).await {
        Ok(s) => s,
        // 請求不見了：下次重新送
        Err(ApiError::Unavailable) => {
            *cloud.member.pending.lock() = None;
            return Ok(());
        }
        Err(e) => return Err(e.into()),
    };
    match state.status.as_str() {
        "granted" => {
            let opened = {
                let pending = cloud.member.pending.lock();
                pending.as_ref().and_then(|p| p.req.open(state.r#pub.as_deref()?, state.sealed.as_deref()?))
            };
            match opened {
                Some(key) if server_key.is_none_or(|id| id == handover::key_id(&key)) => cloud.key_ready(key),
                // 解不開，或金鑰和帳號的不一致（例如剛好換了金鑰）：重新請求
                _ => *cloud.member.pending.lock() = None,
            }
        }
        "denied" => {
            *cloud.member.pending.lock() = None;
            *cloud.member.key.lock() = KeyView::Denied;
        }
        "expired" => *cloud.member.pending.lock() = None,
        _ => {}
    }
    Ok(())
}
