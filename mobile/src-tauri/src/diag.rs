//! Android 版的錯誤回報（共用部分在電腦版的 diag_core.rs）：
//! - 日誌寫在 App 資料夾的 logs/copyc.log。
//! - 出錯時：App 在前景就直接在畫面上詢問；在背景就先發通知，打開 App 時再詢問。
//! - 回答「回報」會附上簡述與帳號 email；沒回答、按「不用」、或同一種錯誤今天已經問過兩次：
//!   設定「自動上傳錯誤報告」開著就匿名上傳，關著就不上傳。
//! - Rust 與 Kotlin 的當機都會存檔，下次開啟時詢問。

#[path = "../../../src-tauri/src/diag_core.rs"]
#[allow(dead_code)]
pub mod core;

use crate::android;
use crate::cloud::Cloud;
use core::{Limiter, Log, Problem, REPORT_LINES};
use parking_lot::Mutex;
use serde::Serialize;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, OnceLock};
use tauri::{AppHandle, Emitter, Manager};

static LOG: LazyLock<Log> = LazyLock::new(Log::default);
static LIMIT: LazyLock<Limiter> = LazyLock::new(Limiter::default);
static UPLOADS: LazyLock<Limiter> = LazyLock::new(|| Limiter::new(core::UPLOADS_PER_DAY));
/// 等待使用者回答的問題（照順序）
static PENDING: LazyLock<Mutex<BTreeMap<u64, Problem>>> = LazyLock::new(|| Mutex::new(BTreeMap::new()));
static NEXT: AtomicU64 = AtomicU64::new(1);
static APP: OnceLock<AppHandle> = OnceLock::new();

pub fn log(area: &str, message: &str) {
    LOG.push(area, message);
}

/// App 啟動時呼叫（Cloud 建好之後）。
pub fn init(app: &AppHandle) {
    let _ = APP.set(app.clone());
    let dir = app.state::<Cloud>().dir().join("logs");
    LOG.set_file(dir.join("copyc.log"));
    let crash = dir.join("crash.json");
    let hook_file = crash.clone();
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        core::write_crash(&hook_file, info, &LOG);
        previous(info);
    }));
    log("app", &format!("CopyC {} on {}", app.package_info().version, os_version()));
    let kotlin = android::crash_file().map(std::path::PathBuf::from);
    let crashes: Vec<Problem> = [Some(crash), kotlin].into_iter().flatten().filter_map(|p| core::take_crash(&p)).collect();
    for problem in crashes {
        handle(problem);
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
    PENDING.lock().insert(id, problem);
    if app.state::<Cloud>().is_foreground() {
        let _ = app.emit("problem", id);
    } else {
        android::notify_problem();
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(core::ANSWER_WAIT).await;
        let left = PENDING.lock().remove(&id);
        if let Some(problem) = left {
            decline(&app, problem);
        }
    });
}

fn decline(app: &AppHandle, problem: Problem) {
    if !app.state::<Cloud>().prefs().error_reports || !UPLOADS.allow(&problem.sig(), core::now_ms()) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = upload(&app, &problem, "", "").await {
            log("report", &format!("anonymous upload failed: {e}"));
        }
    });
}

fn os_version() -> String {
    static OS: OnceLock<String> = OnceLock::new();
    OS.get_or_init(|| android::os_version().unwrap_or_else(|| "Android".into())).clone()
}

async fn upload(app: &AppHandle, problem: &Problem, description: &str, email: &str) -> Result<(), String> {
    let version = app.package_info().version.to_string();
    let cloud = app.state::<Cloud>();
    let os = os_version();
    let ctx = core::Context { platform: "android", device: &cloud.device_id, version: &version, os: &os, lang: "" };
    let result = core::upload(&cloud.http, &ctx, problem, description, email).await;
    log("report", if result.is_ok() { "report sent" } else { "report failed" });
    result
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pending {
    /// 0＝使用者自己按「回報問題」
    id: u64,
    kind: String,
    email: Option<String>,
}

/// 回報畫面的內容：id 0 時是最早還沒回答的問題（沒有的話就是使用者自己回報）。
pub fn pending(app: &AppHandle, id: u64) -> Pending {
    let email = app.state::<Cloud>().account_email();
    let found = {
        let pending = PENDING.lock();
        if id == 0 { None } else { pending.get(&id).map(|p| (id, p.kind.clone())) }
    };
    match found {
        Some((id, kind)) => Pending { id, kind, email },
        None => Pending { id: 0, kind: "manual".into(), email },
    }
}

/// App 回到前景時：還有沒回答的問題就回傳最早那個的編號。
pub fn next() -> Option<u64> {
    PENDING.lock().keys().next().copied()
}

pub async fn send(app: &AppHandle, id: u64, description: String, email: String) -> Result<(), String> {
    let problem = PENDING
        .lock()
        .remove(&id)
        .unwrap_or_else(|| Problem::new("manual", "user", "", LOG.tail(REPORT_LINES)));
    upload(app, &problem, &description.chars().take(1000).collect::<String>(), &email).await
}

pub fn dismiss(app: &AppHandle, id: u64) {
    let left = PENDING.lock().remove(&id);
    if let Some(problem) = left {
        decline(app, problem);
    }
}
