//! Android 版的 CopyC 帳號（可以綁定 Google 與 Apple）與加密金鑰交接，規則和電腦版的 cloud/member.rs 相同：
//!
//! - 用 Google 登入：金鑰在使用者自己的 Google Drive；伺服器開放帳號功能後自動建立（或登入）CopyC 帳號。
//! - 用 Apple 登入（這支沒有 Google）：Drive 的功能（歷史紀錄、跨網路傳檔）停用；
//!   金鑰由另一台已登入的裝置核准後交給這支。帳號裡的第一台裝置自己產生金鑰。
//! - Apple 登入走瀏覽器：登入完成後網頁跳回 copyc://auth?code=…&state=…，MainActivity 交給畫面，再由 [`Cloud::apple_finish`] 換 token。

use crate::cloud::{
    account::{self, AccountInfo, ApiError},
    crypto::Key,
    handover, now_ms, Account, Cloud, CloudError, LOCAL_KEY_FILE, SESSION_FILE,
};
use parking_lot::Mutex;
use serde::Serialize;
use std::{
    collections::HashSet,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};

const POLL: Duration = Duration::from_secs(4);
const EVERY: Duration = Duration::from_secs(5 * 60);
const REQUEST_LIFETIME: Duration = Duration::from_secs(14 * 60);
const UPGRADE_RETRY: Duration = Duration::from_secs(6 * 60 * 60);
/// Apple 登入的網頁要在這段時間內跳回 App
const APPLE_WAIT: Duration = Duration::from_secs(10 * 60);

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum KeyView {
    #[default]
    Unknown,
    Ready,
    Waiting { code: String },
    Denied,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Approval {
    pub id: String,
    pub name: String,
    pub platform: String,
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
    shown: Mutex<HashSet<String>>,
    upgrade_tried: Mutex<Option<Instant>>,
    /// 進行中的 Apple 登入：（state, 開始時間）
    apple: Mutex<Option<(String, Instant)>>,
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

fn cloud_drive(cloud: &Cloud) -> bool {
    cloud.drive()
}

fn random_state() -> String {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    URL_SAFE_NO_PAD.encode(rand::random::<[u8; 16]>())
}

impl Cloud {
    fn read_file(&self, name: &str) -> Option<String> {
        std::fs::read_to_string(self.dir().join(name)).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
    }

    pub(crate) fn has_copyc(&self) -> bool {
        self.account.lock().as_ref().is_some_and(|a| a.id.is_some()) && self.read_file(SESSION_FILE).is_some()
    }

    /// CopyC 的存取 token；快過期就用長效 token 換新的（順便更新帳號資料）。沒有 CopyC 帳號回傳 Unavailable。
    pub(crate) async fn copyc_access(&self) -> Result<String, CloudError> {
        let mut guard = self.copyc.lock().await;
        if let Some((token, exp)) = guard.as_ref().filter(|(_, exp)| *exp > now_ms() + 60_000) {
            let _ = exp;
            return Ok(token.clone());
        }
        if self.account.lock().as_ref().is_none_or(|a| a.id.is_none()) {
            return Err(CloudError::Unavailable);
        }
        let refresh = self.read_file(SESSION_FILE).ok_or(CloudError::Unavailable)?;
        match account::refresh(&self.http, &refresh).await {
            Ok(s) => {
                *guard = Some((s.access.clone(), now_ms() + s.expires_in * 1000));
                drop(guard);
                self.apply_account(s.account);
                Ok(s.access)
            }
            // 帳號在另一台裝置被刪除，或這支被登出：交給 cloud::run 整個登出
            Err(ApiError::SignedOut) => Err(CloudError::SignedOut),
            Err(e) => Err(e.into()),
        }
    }

    pub(crate) fn apply_account(&self, info: AccountInfo) {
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
        if key_changed && !self.drive() && self.local_key().is_none() {
            *self.key.lock() = None;
            self.account_now.notify_one();
        }
        self.changed();
    }

    /// 用 Google 登入後同時登入 CopyC 帳號（第一次會建立）。伺服器還沒開放時什麼都不做。
    pub(crate) async fn copyc_with_google(&self, access_token: &str) {
        let Ok(s) = account::sign_in_google(&self.http, access_token, &self.device_id).await else { return };
        let Some(refresh) = s.refresh.clone() else { return };
        if std::fs::write(self.dir().join(SESSION_FILE), &refresh).is_err() {
            return;
        }
        *self.copyc.lock().await = Some((s.access.clone(), now_ms() + s.expires_in * 1000));
        self.apply_account(s.account);
    }

    /* ---------------- 用 Apple 登入（瀏覽器） ---------------- */

    /// 伺服器開通「用 Apple 登入」了沒；還沒開通時畫面上不顯示 Apple 的按鈕。
    pub async fn apple_available(&self) -> bool {
        account::apple_available(&self.http).await.unwrap_or(false)
    }

    /// 開始用 Apple 登入（已經登入時是綁定 Apple）：回傳要在瀏覽器打開的網址。
    pub async fn apple_start(&self) -> Result<String, CloudError> {
        if !account::apple_available(&self.http).await.unwrap_or(false) {
            return Err(CloudError::AppleUnavailable);
        }
        let ticket = if self.signed_in() {
            let access = self.copyc_access().await?;
            Some(account::link_ticket(&self.http, &access).await?)
        } else {
            None
        };
        let state = random_state();
        *self.member.apple.lock() = Some((state.clone(), Instant::now()));
        Ok(account::apple_start_url("copyc://auth", &state, ticket.as_deref()))
    }

    /// 瀏覽器跳回 copyc://auth?code=…&state=…：換 token 完成登入（或綁定）。
    pub async fn apple_finish(&self, url: &str) -> Result<(), CloudError> {
        let parsed = reqwest::Url::parse(url).map_err(|_| CloudError::SignInFailed)?;
        let param = |k: &str| parsed.query_pairs().find(|(key, _)| key == k).map(|(_, v)| v.into_owned());
        let expected = self.member.apple.lock().take();
        let Some((state, since)) = expected else { return Err(CloudError::SignInFailed) };
        if param("state").as_deref() != Some(state.as_str()) || since.elapsed() > APPLE_WAIT {
            return Err(CloudError::SignInFailed);
        }
        let code = match (param("code"), param("error")) {
            (Some(code), _) => code,
            (None, Some(e)) if e == "linked_elsewhere" => return Err(CloudError::LinkedElsewhere),
            (None, Some(e)) if e == "cancelled" => return Err(CloudError::Cancelled),
            _ => return Err(CloudError::SignInFailed),
        };
        let s = account::exchange(&self.http, &code, &self.device_id).await?;
        let refresh = s.refresh.clone().ok_or(CloudError::Network)?;
        if let Some(old) = self.read_file(SESSION_FILE) {
            account::sign_out(&self.http, &old).await;
        }
        std::fs::write(self.dir().join(SESSION_FILE), &refresh).map_err(|_| CloudError::Network)?;
        *self.copyc.lock().await = Some((s.access.clone(), now_ms() + s.expires_in * 1000));
        if !self.signed_in() {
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
            });
        }
        self.apply_account(s.account);
        self.apply_background();
        self.lan_wake.notify_one();
        self.account_now.notify_one();
        self.wake_relay();
        Ok(())
    }

    /// 解除綁定。解除 Google 時，這支的 Google 授權也一併撤銷，金鑰留在手機上。
    pub async fn unlink(&self, provider: &str) -> Result<(), CloudError> {
        let access = self.copyc_access().await?;
        let info = account::unlink(&self.http, &access, provider).await?;
        self.apply_account(info);
        if provider == "google" && self.drive() {
            if let Some(k) = self.key.lock().clone() {
                self.save_local_key(&k);
            }
            self.drop_google().await;
        }
        Ok(())
    }

    /// 這支不再用 Google：Drive 的功能停用。
    pub(crate) async fn drop_google(&self) {
        self.revoke_google().await;
        if let Some(a) = self.account.lock().as_mut() {
            a.google = false;
            a.sub.clear();
        }
        self.save_account();
        self.changed();
    }

    /// 刪除帳號：Google Drive 上的 CopyC 資料（有登入 Google 時）、伺服器上的帳號，然後登出。
    pub async fn delete_account(&self) -> Result<(), CloudError> {
        if self.drive() {
            let token = self.access_token().await?;
            let drive = crate::cloud::drive::Drive { http: &self.http, token: &token };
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

    pub(crate) fn saved_key(&self) -> Option<Key> {
        self.read_file(LOCAL_KEY_FILE).and_then(|s| Key::from_base64(&s))
    }

    /// 這支保存的金鑰，而且和伺服器上的指紋一致（伺服器還沒有指紋時也算）。
    pub(crate) fn local_key(&self) -> Option<Key> {
        let key = self.saved_key()?;
        let expected = self.account.lock().as_ref().and_then(|a| a.key_id.clone());
        match expected {
            Some(id) if id != handover::key_id(&key) => None,
            _ => Some(key),
        }
    }

    fn save_local_key(&self, key: &Key) {
        let _ = std::fs::write(self.dir().join(LOCAL_KEY_FILE), key.to_base64());
    }

    fn key_ready(&self, key: Key) {
        self.save_local_key(&key);
        *self.key.lock() = Some(key);
        *self.member.pending.lock() = None;
        *self.member.key.lock() = KeyView::Ready;
        self.wake_relay();
        self.lan_wake.notify_one();
        self.changed();
    }

    /// 「沒有其他裝置可以核准」：在這支建立新的金鑰。
    pub async fn reset_key(&self) -> Result<(), CloudError> {
        if self.drive() {
            return Ok(());
        }
        let access = self.copyc_access().await?;
        let key = Key::generate();
        let id = handover::key_id(&key);
        if account::set_key(&self.http, &access, &id, true).await? != id {
            return Err(CloudError::Network);
        }
        if let Some(a) = self.account.lock().as_mut() {
            a.key_id = Some(id);
        }
        self.save_account();
        self.key_ready(key);
        Ok(())
    }

    pub fn retry_key_request(&self) {
        *self.member.pending.lock() = None;
        *self.member.key.lock() = KeyView::Unknown;
        self.account_now.notify_one();
        self.changed();
    }

    pub async fn answer_request(&self, id: &str, allow: bool) -> Result<(), CloudError> {
        let Some(item) = self.member.approvals.lock().iter().find(|a| a.id == id).cloned() else { return Ok(()) };
        let access = self.copyc_access().await?;
        let grant = if allow {
            let key = self.key().await?;
            Some(handover::seal_for(&item.public, &key).ok_or(CloudError::Network)?)
        } else {
            None
        };
        match account::answer(&self.http, &access, id, &self.device_id, grant).await {
            Ok(()) | Err(ApiError::Unavailable) => {}
            Err(e) => return Err(e.into()),
        }
        self.member.approvals.lock().retain(|a| a.id != id);
        self.changed();
        Ok(())
    }

    /// 中繼送來的伺服器通知（{"t":…}）：叫醒帳號檢查。回傳 true 表示是通知（不是加密內容）。
    pub(crate) fn relay_notice(&self, text: &str) -> bool {
        if !text.starts_with("{\"t\":") {
            return false;
        }
        let is_notice = serde_json::from_str::<serde_json::Value>(text).is_ok_and(|v| v.get("t").is_some_and(|t| t.is_string()));
        if is_notice {
            self.account_now.notify_one();
        }
        is_notice
    }
}

/* ---------------- 背景工作 ---------------- */

pub async fn run(app: AppHandle) {
    let cloud = app.state::<Cloud>();
    loop {
        if !cloud.signed_in() {
            cloud.member.reset();
        } else {
            if !cloud.has_copyc() && cloud.drive() {
                let due = cloud.member.upgrade_tried.lock().is_none_or(|t| t.elapsed() > UPGRADE_RETRY);
                if due {
                    *cloud.member.upgrade_tried.lock() = Some(Instant::now());
                    if let Ok(token) = cloud.access_token().await {
                        cloud.copyc_with_google(&token).await;
                    }
                }
            }
            if cloud.has_copyc() {
                if let Err(e) = tick(&app, &cloud).await {
                    crate::diag::log("account", &format!("check failed: {e:?}"));
                }
            } else if cloud.drive() {
                *cloud.member.key.lock() = KeyView::Ready;
            }
        }
        let wait = if cloud.member.pending.lock().is_some() { POLL } else { EVERY };
        tokio::select! {
            _ = tokio::time::sleep(wait) => {}
            _ = cloud.account_now.notified() => {}
        }
    }
}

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

    if cloud.drive() {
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
        let key = Key::generate();
        let id = handover::key_id(&key);
        if account::set_key(&cloud.http, &access, &id, false).await? == id {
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

    if cloud.key.lock().is_some() {
        let mine = cloud.device_id.clone();
        let list: Vec<Approval> = account::pending_requests(&cloud.http, &access)
            .await?
            .into_iter()
            .filter(|r| r.device != mine)
            .map(|r| Approval { code: handover::verification_code(&r.r#pub), id: r.id, name: r.name, platform: r.platform, public: r.r#pub })
            .collect();
        let fresh: Vec<String> = {
            let mut shown = cloud.member.shown.lock();
            list.iter().filter(|a| shown.insert(a.id.clone())).map(|a| a.name.clone()).collect()
        };
        *cloud.member.approvals.lock() = list;
        // App 不在前景：用通知告訴使用者有裝置想加入
        if let Some(name) = fresh.first() {
            if !cloud.is_foreground() {
                crate::android::notify_key_request(name);
            }
        }
    } else {
        cloud.member.approvals.lock().clear();
    }
    let _ = app;
    cloud.changed();
    Ok(())
}

async fn request_key(cloud: &Cloud, access: &str, server_key: Option<&str>) -> Result<(), CloudError> {
    let expired = cloud.member.pending.lock().as_ref().is_some_and(|p| p.since.elapsed() > REQUEST_LIFETIME);
    if expired {
        *cloud.member.pending.lock() = None;
    }
    let pending = cloud.member.pending.lock().as_ref().map(|p| p.id.clone());
    let Some(id) = pending else {
        if *cloud.member.key.lock() == KeyView::Denied {
            return Ok(());
        }
        let req = handover::Request::new();
        let out = account::request_key(&cloud.http, access, &cloud.device_id, &cloud.name(), "android", &req.public).await?;
        // 驗證碼用這台自己的公鑰算，不用伺服器回傳的：伺服器若換掉公鑰，兩邊的數字就對不起來
        *cloud.member.key.lock() = KeyView::Waiting { code: handover::verification_code(&req.public) };
        *cloud.member.pending.lock() = Some(Pending { req, id: out.id, since: Instant::now() });
        return Ok(());
    };
    let state = match account::key_request(&cloud.http, access, &id).await {
        Ok(s) => s,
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
