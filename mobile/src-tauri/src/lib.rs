//! CopyC Android 版（第 1 階段原型）：用 Google 登入、App 開著時收到電腦傳來的內容就放進剪貼簿，
//! 以及把手機的剪貼簿（或從分享選單傳來的文字）傳到電腦。

mod diag;
mod android;
mod auth;
mod ble;
mod cloud;
mod files;
mod history;
mod lan;
mod member;
mod store;

use cloud::{ClipEvent, Cloud, CloudError, Prefs, Status};
use serde::Serialize;
use tauri::{Manager, State};

#[tauri::command]
fn status(cloud: State<'_, Cloud>) -> Status {
    cloud.status()
}

/// 登入：跳出 Google 的帳號選擇與同意畫面。
#[tauri::command]
async fn sign_in(app: tauri::AppHandle) -> Result<(), CloudError> {
    app.state::<Cloud>().sign_in().await
}

/// 伺服器開通「用 Apple 登入」了沒（還沒開通就不顯示 Apple 的按鈕）。
#[tauri::command]
async fn apple_available(app: tauri::AppHandle) -> bool {
    app.state::<Cloud>().apple_available().await
}

/// 用 Apple 登入（已經登入時是綁定 Apple）：回傳要在瀏覽器打開的網址。
#[tauri::command]
async fn apple_start(app: tauri::AppHandle) -> Result<String, CloudError> {
    app.state::<Cloud>().apple_start().await
}

/// 瀏覽器跳回 copyc://auth 之後完成登入。
#[tauri::command]
async fn apple_finish(app: tauri::AppHandle, url: String) -> Result<(), CloudError> {
    let cloud = app.state::<Cloud>();
    let result = cloud.apple_finish(&url).await;
    cloud.changed();
    result
}

#[tauri::command]
async fn unlink(app: tauri::AppHandle, provider: String) -> Result<(), CloudError> {
    if provider != "google" && provider != "apple" {
        return Ok(());
    }
    app.state::<Cloud>().unlink(&provider).await
}

/// 會員中心：Google Play 上的商品與當地價格。
#[tauri::command]
async fn store_products(app: tauri::AppHandle) -> Result<Vec<store::Product>, store::StoreError> {
    store::products(&app).await
}

/// 購買（一次性或每月支持），完成後更新會員等級。
#[tauri::command]
async fn store_buy(app: tauri::AppHandle, product: String) -> Result<(), store::StoreError> {
    store::buy(&app, &product).await
}

/// 目前的每月支持（Google Play 訂閱）。
#[tauri::command]
async fn store_subscriptions(app: tauri::AppHandle) -> Result<Vec<store::Subscription>, store::StoreError> {
    store::subscriptions(&app).await
}

/// 補交已付款、還沒記上的購買。
#[tauri::command]
async fn store_restore(app: tauri::AppHandle) -> Result<usize, store::StoreError> {
    store::restore(&app).await
}

#[tauri::command]
async fn delete_account(app: tauri::AppHandle) -> Result<(), CloudError> {
    app.state::<Cloud>().delete_account().await
}

#[tauri::command]
async fn key_answer(app: tauri::AppHandle, id: String, allow: bool) -> Result<(), CloudError> {
    app.state::<Cloud>().answer_request(&id, allow).await
}

#[tauri::command]
async fn key_reset(app: tauri::AppHandle) -> Result<(), CloudError> {
    app.state::<Cloud>().reset_key().await
}

#[tauri::command]
fn key_retry(app: tauri::AppHandle) {
    app.state::<Cloud>().retry_key_request();
}

#[tauri::command]
async fn sign_out(app: tauri::AppHandle) {
    app.state::<Cloud>().sign_out().await;
}

/// 讀手機目前的剪貼簿（App 在前景時 Android 才允許）。
#[tauri::command]
fn read_clipboard(app: tauri::AppHandle) -> Option<String> {
    use tauri_plugin_clipboard_manager::ClipboardExt;
    app.clipboard().read_text().ok().filter(|t| !t.trim().is_empty())
}

/// 把歷史裡的一則內容放回手機的剪貼簿。
#[tauri::command]
fn write_clipboard(app: tauri::AppHandle, text: String) -> bool {
    use tauri_plugin_clipboard_manager::ClipboardExt;
    app.clipboard().write_text(text).is_ok()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Sent {
    clip: Option<ClipEvent>,
    /// 這段文字就是剛從電腦收到的，不再傳回去
    echo: bool,
}

#[tauri::command]
async fn send_text(app: tauri::AppHandle, text: String) -> Result<Sent, CloudError> {
    let cloud = app.state::<Cloud>();
    if text.trim().is_empty() {
        return Ok(Sent { clip: None, echo: false });
    }
    if cloud.is_last_received(&text) {
        return Ok(Sent { clip: None, echo: true });
    }
    Ok(Sent { clip: Some(cloud.send(&text).await?), echo: false })
}

/// 背景接收、同一個網路直接互傳的開關。
#[tauri::command]
fn set_prefs(cloud: State<'_, Cloud>, prefs: Prefs) {
    cloud.set_prefs(prefs);
}

/// 回報畫面的內容（id 0＝使用者自己按「回報問題」）。
#[tauri::command]
fn report_pending(app: tauri::AppHandle, id: u64) -> diag::Pending {
    diag::pending(&app, id)
}

/// 還沒回答的問題（App 回到前景時詢問）。
#[tauri::command]
fn report_next() -> Option<u64> {
    diag::next()
}

#[tauri::command]
async fn report_send(app: tauri::AppHandle, id: u64, description: String, email: String) -> Result<(), String> {
    diag::send(&app, id, description, email).await
}

#[tauri::command]
fn report_dismiss(app: tauri::AppHandle, id: u64) {
    diag::dismiss(&app, id);
}

/// 下拉重新整理。
#[tauri::command]
fn refresh_all(cloud: State<'_, Cloud>) {
    cloud.refresh();
}

/// 自訂裝置名稱（空白＝用手機的名稱）。
#[tauri::command]
fn set_device_name(cloud: State<'_, Cloud>, name: String) {
    cloud.set_name(&name);
}

/// 畫面離開前景（之後收到的內容改用通知）。
#[tauri::command]
fn pause(cloud: State<'_, Cloud>) {
    cloud.pause();
}

/// 手機上已經有的歷史紀錄（不連網）。
#[tauri::command]
fn history_cached(cloud: State<'_, Cloud>) -> Vec<history::Item> {
    history::cached(&cloud)
}

/// 從 Google Drive 下載各電腦新的備份並合併。
#[tauri::command]
async fn history_refresh(app: tauri::AppHandle) -> Result<Vec<history::Item>, CloudError> {
    history::refresh(&app.state::<Cloud>()).await
}

/// 畫面回到前景時呼叫：重新確認即時同步連線。
#[tauri::command]
fn resume(cloud: State<'_, Cloud>) {
    cloud.resume();
}

/// 互傳檔案：可以傳給誰、傳送紀錄、經由 Google Drive 收到的檔案。
#[tauri::command]
fn files_status(app: tauri::AppHandle) -> files::Status {
    files::status(&app)
}

/// 傳送已經準備好的檔案（App 暫存資料夾裡的路徑）。
#[tauri::command]
fn files_send(app: tauri::AppHandle, paths: Vec<String>, peer: String) -> usize {
    files::send(&app, paths, peer)
}

/// 下載經由 Google Drive 傳來的檔案；超過 24 小時回傳 "expired"。
#[tauri::command]
async fn files_download(app: tauri::AppHandle, mid: String) -> Result<(), String> {
    files::download(&app, &mid).await
}

#[tauri::command]
fn files_cancel(app: tauri::AppHandle, id: u64) {
    app.state::<files::Files>().cancel(&app, id);
}

#[tauri::command]
fn files_clear(app: tauri::AppHandle) {
    app.state::<files::Files>().clear(&app);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(auth::plugin())
        .plugin(store::plugin())
        .invoke_handler(tauri::generate_handler![
            status,
            sign_in,
            sign_out,
            apple_available,
            apple_start,
            apple_finish,
            unlink,
            delete_account,
            store_products,
            store_buy,
            store_restore,
            store_subscriptions,
            key_answer,
            key_reset,
            key_retry,
            read_clipboard,
            write_clipboard,
            send_text,
            resume,
            pause,
            set_prefs,
            set_device_name,
            refresh_all,
            report_pending,
            report_next,
            report_send,
            report_dismiss,
            history_cached,
            history_refresh,
            files_status,
            files_send,
            files_download,
            files_cancel,
            files_clear,
        ])
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            app.manage(Cloud::new(app.handle().clone(), dir));
            // 錯誤回報：日誌與當機紀錄（上次當機的話詢問要不要回報）
            diag::init(app.handle());
            app.manage(files::Files::default());
            app.manage(ble::Ble::default());
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move { cloud::run(handle).await });
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move { lan::run(handle).await });
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move { files::run(handle).await });
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move { ble::run(handle).await });
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move { member::run(handle).await });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("無法啟動 CopyC");
}
