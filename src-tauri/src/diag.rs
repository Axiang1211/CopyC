//! 電腦版的錯誤回報（共用部分在 diag_core.rs）：
//! - 日誌寫在 App 資料夾的 logs/copyc.log。
//! - 出錯時用通知框詢問「要回報這個問題嗎？」；按「回報」打開偏好設定的回報視窗，
//!   可以填簡述，連同帳號 email 一起送出。
//! - 沒回答、按「不用」、或同一種錯誤今天已經問過兩次：設定「自動上傳錯誤報告」開著就匿名上傳，關著就不上傳。
//! - 當機（panic）時存檔，下次開啟再詢問。

use crate::cloud::Cloud;
use crate::diag_core::{self as core, Limiter, Log, Problem, REPORT_LINES};
use crate::state::AppState;
use parking_lot::Mutex;
use serde::Serialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, OnceLock};
use tauri::{AppHandle, Manager};

static LOG: LazyLock<Log> = LazyLock::new(Log::default);
static LIMIT: LazyLock<Limiter> = LazyLock::new(Limiter::default);
static UPLOADS: LazyLock<Limiter> = LazyLock::new(|| Limiter::new(core::UPLOADS_PER_DAY));
static PENDING: LazyLock<Mutex<HashMap<u64, Problem>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
static NEXT: AtomicU64 = AtomicU64::new(1);
static APP: OnceLock<AppHandle> = OnceLock::new();
static CRASH_FILE: OnceLock<PathBuf> = OnceLock::new();

/// 記一行日誌（不要放剪貼簿內容、檔名或 email；email 會自動遮掉）。
pub fn log(area: &str, message: &str) {
    LOG.push(area, message);
}

/// App 啟動時呼叫：開日誌檔、裝上當機紀錄，上次當機的話稍後詢問。
pub fn init(app: &AppHandle) {
    let _ = APP.set(app.clone());
    if let Ok(dir) = app.path().app_data_dir() {
        LOG.set_file(dir.join("logs").join("copyc.log"));
        let crash = dir.join("logs").join("crash.json");
        let _ = CRASH_FILE.set(crash.clone());
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            core::write_crash(&crash, info, &LOG);
            previous(info);
        }));
    }
    log("app", &format!("CopyC {} on {} {}", app.package_info().version, crate::platform::PLATFORM, os_version()));
    if let Some(problem) = CRASH_FILE.get().and_then(|p| core::take_crash(p)) {
        // 等通知框與系統匣都準備好再問
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(8)).await;
            handle(problem);
        });
    }
}

/// 發生錯誤：記進日誌，並依頻率決定要不要詢問使用者。
pub fn error(kind: &str, code: &str, message: &str) {
    log(kind, message);
    handle(Problem::new(kind, code, message, LOG.tail(REPORT_LINES)));
}

fn handle(problem: Problem) {
    let Some(app) = APP.get() else { return };
    if !LIMIT.allow(&problem.sig(), core::now_ms()) {
        decline(app, problem);
        return;
    }
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    let kind = problem.kind.clone();
    PENDING.lock().insert(id, problem);
    crate::hud::problem(app, id, &kind);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(core::ANSWER_WAIT).await;
        let left = PENDING.lock().remove(&id);
        if let Some(problem) = left {
            decline(&app, problem);
        }
    });
}

/// 沒有選「回報」：設定開著就匿名上傳。
fn decline(app: &AppHandle, problem: Problem) {
    if !app.state::<AppState>().settings.lock().error_reports || !UPLOADS.allow(&problem.sig(), core::now_ms()) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = upload(&app, &problem, "", "").await {
            log("report", &format!("anonymous upload failed: {e}"));
        }
    });
}

fn os_version() -> &'static str {
    static OS: OnceLock<String> = OnceLock::new();
    OS.get_or_init(|| {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            // 「Microsoft Windows [Version 10.0.22631.4460]」
            let out = std::process::Command::new("cmd").args(["/c", "ver"]).creation_flags(0x0800_0000).output();
            let text = out.ok().and_then(|o| String::from_utf8(o.stdout).ok()).unwrap_or_default();
            let version = text.split(['[', ']']).nth(1).unwrap_or("").replace("Version ", "");
            format!("Windows {} ({})", version.trim(), std::env::consts::ARCH)
        }
        #[cfg(target_os = "macos")]
        {
            let out = std::process::Command::new("sw_vers").arg("-productVersion").output();
            let version = out.ok().and_then(|o| String::from_utf8(o.stdout).ok()).unwrap_or_default();
            format!("macOS {} ({})", version.trim(), std::env::consts::ARCH)
        }
        #[cfg(not(any(windows, target_os = "macos")))]
        {
            format!("{} ({})", std::env::consts::OS, std::env::consts::ARCH)
        }
    })
}

async fn upload(app: &AppHandle, problem: &Problem, description: &str, email: &str) -> Result<(), String> {
    let version = app.package_info().version.to_string();
    let lang = format!("{:?}", crate::i18n::resolve(app.state::<AppState>().settings.lock().language));
    let cloud = app.state::<Cloud>();
    let ctx = core::Context {
        platform: crate::platform::PLATFORM,
        device: cloud.device_id(),
        version: &version,
        os: os_version(),
        lang: &lang,
    };
    let http = reqwest::Client::new();
    let result = core::upload(&http, &ctx, problem, description, email).await;
    log("report", if result.is_ok() { "report sent" } else { "report failed" });
    result
}

/* ---------------- 偏好設定的回報視窗 ---------------- */

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pending {
    /// 0＝使用者自己按「回報問題」
    id: u64,
    kind: String,
    message: String,
    /// 登入同步的 Google 帳號（預先填在 email 欄位）
    email: Option<String>,
}

/// 回報視窗要顯示的內容。id 已經過期（超過 10 分鐘）或是 0 時，當成使用者自己回報。
pub fn pending(app: &AppHandle, id: u64) -> Pending {
    let email = app.state::<Cloud>().account_email();
    match PENDING.lock().get(&id) {
        Some(p) => Pending { id, kind: p.kind.clone(), message: p.message.clone(), email },
        None => Pending { id: 0, kind: "manual".into(), message: String::new(), email },
    }
}

/// 按「回報」／「送出」。
pub async fn send(app: &AppHandle, id: u64, description: String, email: String) -> Result<(), String> {
    let problem = PENDING
        .lock()
        .remove(&id)
        .unwrap_or_else(|| Problem::new("manual", "user", "", LOG.tail(REPORT_LINES)));
    upload(app, &problem, &description.chars().take(1000).collect::<String>(), &email).await
}

/// 回報視窗按「不用」。
pub fn dismiss(app: &AppHandle, id: u64) {
    let left = PENDING.lock().remove(&id);
    if let Some(problem) = left {
        decline(app, problem);
    }
}
