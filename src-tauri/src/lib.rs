//! CopyC：常駐背景的複製即時回饋工具。

mod autostart;
mod classify;
mod cloud;
mod commands;
mod diag;
mod diag_core;
mod history;
mod hud;
mod i18n;
mod monitor;
mod platform;
mod remote;
mod settings;
mod settings_window;
mod state;
mod tray;
mod updater;

use settings::Settings;
use state::AppState;
use tauri::{Manager, RunEvent};
use tauri_plugin_autostart::MacosLauncher;

const AUTOSTART_FLAG: &str = "--autostart";

pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            // 重複啟動時直接打開偏好設定，而不是再跑一份常駐程式
            settings_window::open(app);
        }))
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, Some(vec![AUTOSTART_FLAG])))
        .plugin(tauri_plugin_dialog::init());
    // 官網版才有自動更新；Mac App Store 版由 App Store 更新
    #[cfg(feature = "updater")]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    let app = builder
        .invoke_handler(tauri::generate_handler![
            commands::get_settings,
            commands::update_settings,
            commands::get_overview,
            commands::clear_history,
            commands::get_autostart,
            commands::set_autostart,
            commands::preview_hud,
            commands::hud_finished,
            commands::hud_rect,
            commands::open_settings,
            commands::update_install,
            commands::update_store,
            commands::update_check,
            commands::open_download,
            commands::open_kopi,
            commands::history_query,
            commands::history_copy,
            commands::history_delete,
            commands::history_clear,
            commands::cloud_status,
            commands::cloud_sign_in,
            commands::cloud_sign_out,
            commands::cloud_sign_in_apple,
            commands::cloud_unlink,
            commands::cloud_delete_account,
            commands::cloud_key_answer,
            commands::cloud_key_reset,
            commands::cloud_key_retry,
            commands::store_products,
            commands::store_buy,
            commands::store_sync,
            commands::open_subscriptions,
            commands::cloud_apple_available,
            commands::cloud_sync_now,
            commands::cloud_refresh,
            commands::report_open,
            commands::report_pending,
            commands::report_send,
            commands::report_dismiss,
            commands::cloud_delete_all,
            commands::remote_data,
            commands::open_notice,
            commands::transfer_status,
            commands::transfer_send,
            commands::transfer_pick,
            commands::transfer_clipboard,
            commands::transfer_cancel,
            commands::transfer_clear,
            commands::transfer_open,
            commands::transfer_open_dir,
            commands::transfer_pick_dir,
            commands::transfer_download,
            commands::transfer_inbox_open,
            commands::hud_peers,
            commands::hud_send,
        ])
        .setup(|app| {
            // 只常駐在選單列，不出現在 Dock
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            platform::platform_setup();
            // 查這台電腦的型號要一點時間：先在背景查好，偏好設定的「關於」直接顯示
            std::thread::spawn(|| {
                let _ = platform::device_model();
            });

            let settings_path = app.path().app_config_dir()?.join("settings.json");
            let first_run = !settings_path.exists();
            let mut settings = Settings::load(&settings_path);
            if first_run {
                settings.onboarded = false;
                let _ = settings.save(&settings_path);
                // 規格：安裝即用、預設開機自動啟動；使用者可在偏好設定 → 一般關閉。
                // Mac App Store 規定不能未經同意就在登入時自動啟動，App Store 版改由使用者自己打開。
                if !cfg!(feature = "appstore") {
                    let handle = app.handle().clone();
                    std::thread::spawn(move || autostart::set(&handle, true));
                }
            } else {
                // macOS：用現在的位置重新登記開機啟動（搬過位置、或第一次是從 DMG 打開的）
                let handle = app.handle().clone();
                std::thread::spawn(move || autostart::refresh(&handle));
            }
            app.manage(AppState::new(settings, settings_path));
            // 本機複製紀錄：開不起來（例如磁碟唯讀）時只停用歷史功能，不影響通知框
            match history::History::open(&app.path().app_data_dir()?.join("history.sqlite3")) {
                Ok(store) => {
                    let _ = app.state::<AppState>().store.set(store);
                }
                Err(e) => eprintln!("copyc: 無法開啟歷史資料庫：{e}"),
            }

            // 遠端資料（公告、黑名單、同步緊急開關）：先用上次下載的，背景再更新
            remote::load_cached(app.handle());
            remote::start(app.handle());
            // 自動更新：官網版自己下載安裝；Microsoft Store 版請商店更新；Mac App Store 版完全交給 App Store
            updater::start(app.handle());

            let config_dir = app.path().app_config_dir()?;
            let cloud = cloud::Cloud::new(app.handle().clone(), config_dir, &app.state::<AppState>().settings.lock());
            app.manage(cloud);
            // 錯誤回報：日誌與當機紀錄（上次當機的話稍後詢問要不要回報）
            diag::init(app.handle());
            cloud::start(app.handle());

            let handle = app.handle();
            hud::create(handle)?;
            tray::create(handle)?;
            monitor::start(handle.clone());

            let from_autostart = std::env::args().any(|a| a == AUTOSTART_FLAG);
            if first_run && !from_autostart {
                settings_window::open(handle);
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("無法啟動 CopyC");

    app.run(|_app, event| {
        // 關閉設定視窗不結束程式；只有選單的「結束」（帶 exit code）才會真的退出
        if let RunEvent::ExitRequested { api, code: None, .. } = event {
            api.prevent_exit();
        }
    });
}
