//! 雲端同步（選用，預設關閉，登入 Google 後才會啟用）：
//!
//! - **歷史備份**（[`sync`]）：這台電腦的文字類紀錄依天加密後存到使用者自己 Google Drive 的
//!   App 專用資料夾，其他裝置下載後合併進自己的歷史紀錄。
//! - **即時同步**（[`relay`]）：複製的文字加密後經 Cloudflare 轉發給同一個 Google 帳號的其他電腦，
//!   對方直接放進剪貼簿。伺服器只轉發、不保存，也解不開內容。
//! - **區域網路直傳**（[`lan`]）：同一個帳號的電腦在同一個網路裡時直接互傳，
//!   沒有直接收到的裝置才經由上面的中繼轉送。
//!
//! - **檔案互傳**（[`transfer`]）：同一個網路裡的電腦之間，由使用者主動傳送檔案、資料夾與圖片。
//!
//! 剪貼簿裡的圖片、檔案與密碼類內容不會自動同步；只有使用者主動傳送的檔案才會傳到自己的其他電腦。

pub mod account;
pub mod auth;
mod ble;
mod ble_proto;
mod crypto;
mod drive;
pub mod drive_xfer;
mod file_proto;
mod handover;
mod lan;
mod lan_proto;
mod member;
mod relay;
mod remote_xfer;
pub mod store;
pub use remote_xfer::LIMITS_MB as REMOTE_LIMITS_MB;
mod sync;
#[cfg_attr(not(test), allow(dead_code))]
mod texthash;
pub mod transfer;
mod wire;

use crate::{settings::Settings, state::now_ms};
use crypto::Key;
use drive::{Drive, File};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    path::PathBuf,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager};
use tokio::sync::{mpsc, watch, Notify};

const ACCOUNT_FILE: &str = "cloud.json";
const DEVICE_FILE: &str = "device-id";
const KEY_FILE: &str = "copyc-key-v1";
/// 即時同步一次最多傳這麼大的文字。
pub const LIVE_MAX_BYTES: usize = 64 * 1024;
/// 其他裝置傳來的內容寫進剪貼簿後，這段時間內看到同一份內容就當成同步來的，不再轉發。
const ECHO_WINDOW: Duration = Duration::from_secs(5);
/// 記住最近收過的幾則即時同步（同一則可能從區域網路與中繼各收到一次）。
const SEEN_MAX: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CloudError {
    /// 這個版本沒有設定 Google 用戶端，或中繼伺服器尚未啟用
    Unavailable,
    Network,
    /// 使用者關掉了瀏覽器或拒絕授權
    Cancelled,
    /// 授權失效（在 Google 帳號撤銷、或太久沒用），需要重新登入
    SignedOut,
    RateLimited,
    /// 正在登入中
    Busy,
    /// 登入沒有完成（不會自動重試，請使用者再按一次）
    SignInFailed,
    /// 這台裝置還沒有加密金鑰：要在另一台已登入的裝置上核准
    KeyNeeded,
    /// 這個 Google／Apple 帳號已經用在另一個 CopyC 帳號
    LinkedElsewhere,
    /// 只剩一種登入方式時不能解除
    LastIdentity,
    /// 伺服器還沒開放「用 Apple 登入」
    AppleUnavailable,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Account {
    /// 顯示用的 email（Google 優先，其次 Apple）
    email: String,
    /// Google 帳號的 sub；這台裝置沒有登入 Google 時是空的
    sub: String,
    /// CopyC 帳號 ID；伺服器還沒開放帳號功能前登入的舊帳號是 None（只用 Google）
    #[serde(default)]
    id: Option<String>,
    /// 帳號綁定的登入方式
    #[serde(default)]
    identities: Vec<account::Identity>,
    /// 伺服器上帳號金鑰的指紋（最後一次看到的）
    #[serde(default)]
    key_id: Option<String>,
    /// 會員等級（free、plus、pro、max）與累計支持金額（美分），伺服器計算
    #[serde(default = "free_tier")]
    tier: String,
    #[serde(default)]
    spent_cents: u64,
    /// 這台裝置有登入 Google（可以用 Google Drive：歷史備份、跨網路傳檔、金鑰）
    #[serde(default = "yes")]
    google: bool,
    /// 下載過的最新檔案修改時間（RFC 3339），之後只下載比它新的
    #[serde(default)]
    last_pull: String,
    #[serde(default)]
    last_sync: Option<u64>,
}

fn yes() -> bool {
    true
}

fn free_tier() -> String {
    "free".into()
}

struct Session {
    access: String,
    access_exp: u64,
    id: Option<String>,
    id_exp: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Live {
    #[default]
    Off,
    Connecting,
    On,
}

/// 背景工作要不要跑：登入狀態與各個開關。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
struct Config {
    signed_in: bool,
    /// 這台裝置有登入 Google（Drive 相關功能才會跑）
    drive: bool,
    backup: bool,
    live: bool,
    lan: bool,
    ble: bool,
}

impl From<&Settings> for Config {
    /// 使用者的開關，加上遠端資料的緊急開關（例如中繼伺服器出問題時先關掉即時同步）。
    fn from(settings: &Settings) -> Self {
        let remote = crate::remote::features();
        Config {
            signed_in: false,
            drive: false,
            backup: settings.cloud_backup && remote.backup,
            live: settings.cloud_live && remote.live,
            lan: settings.cloud_lan && remote.lan,
            ble: settings.cloud_ble && remote.ble,
        }
    }
}

#[derive(Default)]
struct Runtime {
    busy: bool,
    syncing: bool,
    live: Live,
    error: Option<CloudError>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// 這個版本有沒有設定 Google 登入
    available: bool,
    signed_in: bool,
    email: Option<String>,
    /// 帳號綁定的登入方式（google、apple）
    identities: Vec<account::Identity>,
    /// 這台裝置有登入 Google（歷史備份、跨網路傳檔可以用）
    drive: bool,
    /// 已經是 CopyC 帳號（伺服器開放帳號功能後）
    account: bool,
    /// 加密金鑰：ready、needed（要另一台裝置核准）、waiting（等待核准，附驗證碼）
    key: member::KeyView,
    /// 其他裝置請求加密金鑰，等這台核准
    approvals: Vec<member::Approval>,
    /// 會員等級與累計支持金額（美分）
    tier: String,
    spent_cents: u64,
    device_name: String,
    last_sync: Option<u64>,
    busy: bool,
    syncing: bool,
    live: Live,
    /// 區域網路裡找到幾台同帳號的電腦
    lan_peers: usize,
    /// 用藍牙連著幾支手機
    ble_peers: usize,
    ble_state: ble::BleState,
    ble_error: Option<String>,
    error: Option<CloudError>,
}

struct Incoming {
    /// None：不論是什麼內容（收到的檔案、圖片寫進剪貼簿後，讀回來的雜湊無法事先算出）
    hash: Option<u64>,
    device: String,
    at: Instant,
}

pub struct Cloud {
    app: AppHandle,
    dir: PathBuf,
    http: reqwest::Client,
    device_id: String,
    /// 其他裝置上顯示的名稱（使用者可以在設定裡改）
    device_name: Mutex<String>,
    account: Mutex<Option<Account>>,
    session: tokio::sync::Mutex<Option<Session>>,
    key: Mutex<Option<Key>>,
    runtime: Mutex<Runtime>,
    config: watch::Sender<Config>,
    wake: Notify,
    sync_now: Notify,
    /// 「重新整理」：區域網路馬上廣播並請大家回應
    lan_now: Notify,
    /// 「重新整理」：中繼斷線時不等退避時間，馬上重連
    relay_now: Notify,
    relay_tx: Mutex<Option<mpsc::UnboundedSender<String>>>,
    /// CopyC 帳號的存取 token（一小時）
    copyc: tokio::sync::Mutex<Option<member::Access>>,
    /// 帳號與金鑰交接的狀態
    member: member::State,
    /// 馬上檢查帳號（例如中繼通知有新裝置請求金鑰）
    account_now: Notify,
    incoming: Mutex<Option<Incoming>>,
    lan: lan::Lan,
    ble: ble::Ble,
    seen: Mutex<VecDeque<u64>>,
    pub transfers: transfer::Transfers,
}

impl Cloud {
    pub fn new(app: AppHandle, dir: PathBuf, settings: &Settings) -> Self {
        let account: Option<Account> = std::fs::read_to_string(dir.join(ACCOUNT_FILE))
            .ok()
            .and_then(|s| serde_json::from_str::<Account>(&s).ok())
            .filter(|a| {
                // 有 Google 的 token，或有 CopyC 帳號的長效 token，才算登入中
                (a.google && auth::store::load(&dir).is_some())
                    || (a.id.is_some() && auth::store::load_from(auth::store::SESSION, &dir).is_some())
            })
            .map(|mut a| {
                // Google 的 token 不見了（例如在別處撤銷）但帳號還在：當成只用 Apple
                a.google = a.google && auth::store::load(&dir).is_some();
                a
            });
        let device_id = std::fs::read_to_string(dir.join(DEVICE_FILE))
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| s.len() == 16 && s.chars().all(|c| c.is_ascii_hexdigit()))
            .unwrap_or_else(|| {
                let id = format!("{:016x}", rand::random::<u64>());
                let _ = std::fs::create_dir_all(&dir);
                let _ = std::fs::write(dir.join(DEVICE_FILE), &id);
                id
            });
        let config = Config {
            signed_in: account.is_some(),
            drive: account.as_ref().is_some_and(|a| a.google),
            ..Config::from(settings)
        };
        Self {
            app,
            http: reqwest::Client::builder()
                .timeout(Duration::from_secs(60))
                .user_agent(concat!("CopyC/", env!("CARGO_PKG_VERSION")))
                .build()
                .unwrap_or_default(),
            device_name: Mutex::new(display_name(&settings.device_name)),
            device_id,
            dir,
            account: Mutex::new(account),
            session: tokio::sync::Mutex::new(None),
            key: Mutex::new(None),
            runtime: Mutex::new(Runtime::default()),
            config: watch::Sender::new(config),
            wake: Notify::new(),
            sync_now: Notify::new(),
            lan_now: Notify::new(),
            relay_now: Notify::new(),
            relay_tx: Mutex::new(None),
            copyc: tokio::sync::Mutex::new(None),
            member: member::State::default(),
            account_now: Notify::new(),
            incoming: Mutex::new(None),
            lan: lan::Lan::default(),
            ble: ble::Ble::default(),
            seen: Mutex::new(VecDeque::new()),
            transfers: transfer::Transfers::default(),
        }
    }

    pub fn status(&self) -> Status {
        let account = self.account.lock().clone();
        let rt = self.runtime.lock();
        Status {
            available: auth::CLIENT_ID.is_some_and(|s| !s.is_empty()),
            signed_in: account.is_some(),
            email: account.as_ref().map(|a| a.email.clone()).filter(|e| !e.is_empty()),
            identities: account.as_ref().map(|a| a.identities.clone()).unwrap_or_default(),
            drive: account.as_ref().is_some_and(|a| a.google),
            account: account.as_ref().is_some_and(|a| a.id.is_some()),
            key: self.member.view(),
            approvals: self.member.approvals(),
            tier: account.as_ref().map(|a| a.tier.clone()).unwrap_or_else(|| "free".into()),
            spent_cents: account.as_ref().map_or(0, |a| a.spent_cents),
            device_name: self.name(),
            last_sync: account.and_then(|a| a.last_sync),
            busy: rt.busy,
            syncing: rt.syncing,
            live: rt.live,
            lan_peers: self.lan.count(),
            ble_peers: self.ble.peers().len(),
            ble_state: *self.ble.state.lock(),
            ble_error: self.ble.last_error.lock().clone(),
            error: rt.error,
        }
    }

    fn changed(&self) {
        let _ = self.app.emit("cloud:changed", ());
    }

    fn update(&self, f: impl FnOnce(&mut Runtime)) {
        f(&mut self.runtime.lock());
        self.changed();
    }

    /// 設定變了（開關）時呼叫，讓背景工作開始或停止。
    /// 這台電腦的裝置編號（16 位十六進位，錯誤報告也用它）。
    pub fn device_id(&self) -> &str {
        &self.device_id
    }

    /// 登入同步的 Google 帳號 email（沒登入是 None）。
    pub fn account_email(&self) -> Option<String> {
        self.account.lock().as_ref().map(|a| a.email.clone())
    }

    /// 會員等級（free、plus、pro、max）；沒登入是 free。
    pub fn tier(&self) -> String {
        self.account.lock().as_ref().map_or_else(|| "free".into(), |a| a.tier.clone())
    }

    /// 這台電腦在其他裝置上顯示的名稱。
    pub fn name(&self) -> String {
        self.device_name.lock().clone()
    }

    pub fn apply_settings(&self, settings: &Settings) {
        let name = display_name(&settings.device_name);
        if *self.device_name.lock() != name {
            *self.device_name.lock() = name;
            // 名稱改了：馬上更新 Drive 上的裝置資料，其他裝置下次讀清單就會看到新名稱
            *self.transfers.remote.published.lock() = None;
            self.transfers.remote.wake.notify_one();
            self.changed();
        }
        self.config.send_if_modified(|c| {
            let next = Config { signed_in: c.signed_in, drive: c.drive, ..Config::from(settings) };
            std::mem::replace(c, next) != next
        });
    }

    /// 遠端資料的緊急開關變了。
    pub fn apply_remote(&self, settings: &Settings) {
        self.apply_settings(settings);
    }

    fn set_signed_in(&self, signed_in: bool) {
        let drive = signed_in && self.account.lock().as_ref().is_some_and(|a| a.google);
        self.config.send_modify(|c| {
            c.signed_in = signed_in;
            c.drive = drive;
        });
    }

    /// 有新的本機紀錄：稍後同步一次。
    pub fn nudge(&self) {
        if self.config.borrow().signed_in {
            self.wake.notify_one();
        }
    }

    /// 設定頁的「立即同步」。
    pub fn sync_now(&self) {
        self.sync_now.notify_one();
    }

    /// 偏好設定左下角的「重新整理」：馬上重新找同一個網路裡的裝置、重讀裝置清單與收件匣、
    /// 中繼斷線就立刻重連，並同步一次紀錄。
    pub fn refresh(&self) {
        if !self.config.borrow().signed_in {
            return;
        }
        self.lan_now.notify_one();
        self.relay_now.notify_one();
        *self.ble.last_error.lock() = None;
        self.transfers.remote.refresh();
        self.sync_now.notify_one();
        self.account_now.notify_one();
        self.changed();
    }

    fn save_account(&self) {
        if let Some(a) = &*self.account.lock() {
            let _ = std::fs::write(self.dir.join(ACCOUNT_FILE), serde_json::to_vec_pretty(a).unwrap_or_default());
        }
    }

    /* ---------------- 登入與登出 ---------------- */

    pub async fn sign_in(&self, page: &str) -> Result<(), CloudError> {
        {
            let mut rt = self.runtime.lock();
            if rt.busy {
                return Err(CloudError::Busy);
            }
            rt.busy = true;
            rt.error = None;
        }
        self.changed();
        let result = self.sign_in_inner(page).await.map_err(|e| match e {
            CloudError::Cancelled | CloudError::Unavailable => e,
            _ => CloudError::SignInFailed,
        });
        self.update(|rt| {
            rt.busy = false;
            rt.error = result.err().filter(|e| *e != CloudError::Cancelled);
        });
        result
    }

    async fn sign_in_inner(&self, page: &str) -> Result<(), CloudError> {
        let tokens = auth::sign_in(&self.http, page).await?;
        let refresh = tokens.refresh_token.clone().ok_or(CloudError::Network)?;
        let claims = tokens.id_token.as_deref().and_then(auth::claims).ok_or(CloudError::Network)?;
        let id_token = tokens.id_token.clone().unwrap_or_default();
        // 已經用 Apple 登入（這台沒有 Google）：把 Google 綁到同一個帳號
        let linking = self.account.lock().as_ref().is_some_and(|a| a.id.is_some() && !a.google);
        if linking {
            let linked = match self.copyc_access().await {
                Ok(access) => account::link_google(&self.http, &access, &id_token).await.map_err(CloudError::from),
                Err(e) => Err(e),
            };
            let info = match linked {
                Ok(info) => info,
                Err(e) => {
                    auth::revoke(&self.http, &refresh).await;
                    return Err(e);
                }
            };
            if !auth::store::save(&self.dir, &refresh) {
                return Err(CloudError::Network);
            }
            *self.session.lock().await = Some(session_from(tokens, None));
            if let Some(a) = self.account.lock().as_mut() {
                a.google = true;
                a.sub = claims.sub;
            }
            self.apply_account(info);
            // 有 Google Drive 之後，Drive 上的金鑰為準（背景會比對並通知其他裝置）
            *self.key.lock() = None;
            if let Some(store) = self.app.state::<crate::state::AppState>().store.get() {
                let _ = store.mark_all_unsynced();
            }
            self.set_signed_in(true);
            self.account_now.notify_one();
            return Ok(());
        }
        if !auth::store::save(&self.dir, &refresh) {
            return Err(CloudError::Network);
        }
        *self.session.lock().await = Some(session_from(tokens, None));
        *self.key.lock() = None;
        *self.account.lock() = Some(Account {
            email: claims.email.clone(),
            sub: claims.sub,
            id: None,
            identities: vec![account::Identity { provider: "google".into(), email: Some(claims.email) }],
            key_id: None,
            tier: "free".into(),
            spent_cents: 0,
            google: true,
            last_pull: String::new(),
            last_sync: None,
        });
        self.save_account();
        // 這台電腦既有的紀錄都要備份到（可能是新的）帳號
        if let Some(store) = self.app.state::<crate::state::AppState>().store.get() {
            let _ = store.mark_all_unsynced();
        }
        // CopyC 帳號：伺服器開放了就同時登入（沒開放也不影響 Google 同步，背景之後會再試）
        self.copyc_with_google(&id_token).await;
        self.set_signed_in(true);
        self.account_now.notify_one();
        Ok(())
    }

    /// 登出：撤銷授權、刪掉本機的 token、金鑰，以及其他裝置同步來的紀錄。
    pub async fn sign_out(&self) {
        if let Some(token) = auth::store::load(&self.dir) {
            auth::revoke(&self.http, &token).await;
        }
        if let Some(token) = auth::store::load_from(auth::store::SESSION, &self.dir) {
            account::sign_out(&self.http, &token).await;
        }
        self.forget();
    }

    fn forget(&self) {
        auth::store::delete(&self.dir);
        auth::store::delete_in(auth::store::SESSION, &self.dir);
        auth::store::delete_in(auth::store::KEY, &self.dir);
        if let Ok(mut c) = self.copyc.try_lock() {
            *c = None;
        }
        self.member.reset();
        let _ = std::fs::remove_file(self.dir.join(ACCOUNT_FILE));
        *self.account.lock() = None;
        *self.key.lock() = None;
        if let Ok(mut s) = self.session.try_lock() {
            *s = None;
        }
        remote_xfer::forget(self);
        self.set_signed_in(false);
        if let Some(store) = self.app.state::<crate::state::AppState>().store.get() {
            let _ = store.delete_remote();
        }
        let _ = self.app.emit("history:changed", ());
        self.update(|rt| {
            rt.syncing = false;
            rt.live = Live::Off;
        });
    }

    /// 刪除 Drive 裡 CopyC 的所有資料（所有裝置的備份與金鑰），然後登出。
    pub async fn delete_all(&self) -> Result<(), CloudError> {
        let token = self.access_token().await?;
        let drive = Drive { http: &self.http, token: &token };
        for f in drive.list().await? {
            drive.delete(&f.id).await?;
        }
        self.sign_out().await;
        Ok(())
    }

    /* ---------------- Token ---------------- */

    async fn ensure_session(&self, need_id: bool) -> Result<tokio::sync::MutexGuard<'_, Option<Session>>, CloudError> {
        let mut guard = self.session.lock().await;
        let now = now_ms();
        let fresh = guard.as_ref().is_some_and(|s| {
            s.access_exp > now + 60_000 && (!need_id || (s.id.is_some() && s.id_exp > now + 300_000))
        });
        if !fresh {
            let refresh = auth::store::load(&self.dir).ok_or(CloudError::SignedOut)?;
            match auth::refresh(&self.http, &refresh).await {
                Ok(tokens) => {
                    let prev_id = guard.take().and_then(|s| s.id.map(|id| (id, s.id_exp)));
                    *guard = Some(session_from(tokens, prev_id));
                }
                Err(CloudError::SignedOut) => {
                    drop(guard);
                    if self.has_copyc() {
                        // 還有 CopyC 帳號（例如也綁了 Apple）：只是這台不能再用 Google Drive
                        self.drop_google();
                    } else {
                        self.forget();
                        self.update(|rt| rt.error = Some(CloudError::SignedOut));
                    }
                    return Err(CloudError::SignedOut);
                }
                Err(e) => return Err(e),
            }
        }
        Ok(guard)
    }

    async fn access_token(&self) -> Result<String, CloudError> {
        Ok(self.ensure_session(false).await?.as_ref().map(|s| s.access.clone()).unwrap_or_default())
    }

    async fn id_token(&self) -> Result<String, CloudError> {
        self.ensure_session(true).await?.as_ref().and_then(|s| s.id.clone()).ok_or(CloudError::Network)
    }

    /// 中繼伺服器拒絕了 id_token（例如剛好過期）：下次重新取得。
    async fn drop_id_token(&self) {
        if let Some(s) = self.session.lock().await.as_mut() {
            s.id_exp = 0;
        }
    }

    /* ---------------- 加密金鑰 ---------------- */

    /// 從 Drive 讀取金鑰；沒有就產生一把並上傳。兩台裝置同時產生時，以最早建立的那把為準。
    async fn load_key(&self, drive: &Drive<'_>, files: &[File]) -> Result<Key, CloudError> {
        let relisted;
        let files = if files.iter().any(|f| f.name == KEY_FILE) {
            files
        } else {
            // 用 Apple 登入後才綁 Google：沿用這台已經有的金鑰，其他裝置不用重新核准
            let key = self.saved_key().unwrap_or_else(Key::generate);
            let body = serde_json::json!({ "v": 1, "key": key.to_base64() }).to_string();
            drive.create(KEY_FILE, body.into_bytes()).await?;
            relisted = drive.list().await?;
            &relisted[..]
        };
        let mut keys: Vec<&File> = files.iter().filter(|f| f.name == KEY_FILE).collect();
        keys.sort_by(|a, b| (&a.created_time, &a.id).cmp(&(&b.created_time, &b.id)));
        let chosen = keys.first().ok_or(CloudError::Network)?;
        #[derive(Deserialize)]
        struct KeyFile {
            key: String,
        }
        let raw = drive.download(&chosen.id).await?;
        let key = serde_json::from_slice::<KeyFile>(&raw)
            .ok()
            .and_then(|k| Key::from_base64(&k.key))
            .ok_or(CloudError::Network)?;
        for extra in &keys[1..] {
            let _ = drive.delete(&extra.id).await;
        }

        let previous = self.key.lock().replace(key.clone());
        if previous.is_some_and(|p| p != key) {
            // 金鑰換了（例如另一台裝置刪除了雲端資料後重新開始）：用新金鑰重新上傳
            if let Some(store) = self.app.state::<crate::state::AppState>().store.get() {
                let _ = store.mark_all_unsynced();
            }
        }
        Ok(key)
    }

    /// 帳號的加密金鑰：有 Google Drive 就以 Drive 上的為準；沒有就用這台保存的（由另一台裝置核准給的）。
    async fn key(&self) -> Result<Key, CloudError> {
        if let Some(k) = self.key.lock().clone() {
            return Ok(k);
        }
        if self.config.borrow().drive {
            let token = self.access_token().await?;
            let drive = Drive { http: &self.http, token: &token };
            let files = drive.list().await?;
            return self.load_key(&drive, &files).await;
        }
        let key = self.local_key().ok_or(CloudError::KeyNeeded)?;
        *self.key.lock() = Some(key.clone());
        Ok(key)
    }

    /* ---------------- 即時同步 ---------------- */

    /// 這台電腦複製了文字：加密後先直接傳給同一個網路裡的裝置，其餘的再交給中繼轉送。
    pub fn send_live(&self, text: &str) {
        let config = *self.config.borrow();
        if text.len() > LIVE_MAX_BYTES || !config.live {
            return;
        }
        let Some(key) = self.key.lock().clone() else { return };
        let (_, data) = relay::seal(&key, text, &self.name());
        let targets = if config.lan { self.lan.targets() } else { Vec::new() };
        if targets.is_empty() {
            // 附近用藍牙連著的手機也送一份（沒有網路時就靠它）；對方收過同一則會略過
            self.ble.send_clip(&key, &relay::wire(&data, &[]), &[]);
            if let Some(tx) = self.relay_tx.lock().clone() {
                let _ = tx.send(relay::wire(&data, &[]));
            }
            return;
        }
        let app = self.app.clone();
        tauri::async_runtime::spawn(async move {
            let cloud = app.state::<Cloud>();
            let delivered = lan::deliver(&cloud, targets, relay::wire(&data, &[])).await;
            cloud.ble.send_clip(&key, &relay::wire(&data, &[]), &delivered);
            let tx = cloud.relay_tx.lock().clone();
            if let Some(tx) = tx {
                let _ = tx.send(relay::wire(&data, &delivered));
            }
        });
    }

    /// 這則即時同步是第一次收到嗎？（舊版送來的沒有編號，一律當成第一次。）
    fn first_time(&self, id: u64) -> bool {
        if id == 0 {
            return true;
        }
        let mut seen = self.seen.lock();
        if seen.contains(&id) {
            return false;
        }
        if seen.len() == SEEN_MAX {
            seen.pop_front();
        }
        seen.push_back(id);
        true
    }

    /// 剪貼簿管線看到一份內容：如果是剛剛從其他裝置寫進來的，回傳那台裝置的名稱。
    pub fn take_incoming(&self, hash: u64) -> Option<String> {
        let mut slot = self.incoming.lock();
        match slot.take() {
            Some(i) if i.hash.is_none_or(|h| h == hash) && i.at.elapsed() < ECHO_WINDOW => Some(i.device),
            Some(i) if i.at.elapsed() < ECHO_WINDOW => {
                *slot = Some(i);
                None
            }
            _ => None,
        }
    }

    fn expect_incoming(&self, hash: u64, device: String) {
        *self.incoming.lock() = Some(Incoming { hash: Some(hash), device, at: Instant::now() });
    }

    /// 接下來剪貼簿的變化（不論內容）都標成從 `device` 傳來的。
    fn expect_incoming_any(&self, device: String) {
        *self.incoming.lock() = Some(Incoming { hash: None, device, at: Instant::now() });
    }
}

fn session_from(t: auth::Tokens, prev_id: Option<(String, u64)>) -> Session {
    let now = now_ms();
    let (id, id_exp) = match t.id_token.as_deref().and_then(|id| auth::claims(id).map(|c| (id.to_string(), c.exp))) {
        Some((id, exp)) => (Some(id), exp * 1000),
        None => prev_id.map_or((None, 0), |(id, exp)| (Some(id), exp)),
    };
    Session { access: t.access_token, access_exp: now + t.expires_in * 1000, id, id_exp }
}

/// 使用者取的名稱；沒有取就用系統的電腦名稱。
fn display_name(custom: &str) -> String {
    let custom = custom.trim();
    if custom.is_empty() {
        device_name()
    } else {
        custom.chars().take(40).collect()
    }
}

/// 顯示在其他裝置上的這台電腦名稱（系統的電腦名稱）。
/// 系統的電腦名稱（只讀一次；macOS 要執行 scutil）。
pub(crate) fn system_name() -> &'static str {
    static NAME: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    NAME.get_or_init(device_name)
}

fn device_name() -> String {
    #[cfg(windows)]
    let name = std::env::var("COMPUTERNAME").ok();
    #[cfg(target_os = "macos")]
    let name = std::process::Command::new("scutil")
        .args(["--get", "ComputerName"])
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok());
    #[cfg(not(any(windows, target_os = "macos")))]
    let name = std::env::var("HOSTNAME").ok();
    name.map(|n| n.trim().chars().take(40).collect::<String>())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| "Computer".into())
}

/// 啟動背景工作：定期備份 / 合併歷史，以及即時同步連線。
pub fn start(app: &AppHandle) {
    let a = app.clone();
    tauri::async_runtime::spawn(async move { sync::run(a).await });
    let a = app.clone();
    tauri::async_runtime::spawn(async move { relay::run(a).await });
    let a = app.clone();
    tauri::async_runtime::spawn(async move { lan::run(a).await });
    let a = app.clone();
    tauri::async_runtime::spawn(async move { remote_xfer::run(a).await });
    let a = app.clone();
    tauri::async_runtime::spawn(async move { ble::run(a).await });
    let a = app.clone();
    tauri::async_runtime::spawn(async move { member::run(a).await });
    let a = app.clone();
    std::thread::spawn(move || transfer::cleanup(&a));
}

#[cfg(test)]
mod shared_tests {
    /// Android 版用的 texthash 必須和電腦版剪貼簿管線的雜湊一致，刪除才同步得起來。
    #[test]
    fn shared_text_hash_matches_clipboard_pipeline() {
        for text in ["", "hello", "報價單已更新：$1,280", "482913", "line1\nline2", "  spaced  "] {
            assert_eq!(super::texthash::text_hash(text), crate::classify::text_hash(text), "{text:?}");
        }
    }
}
