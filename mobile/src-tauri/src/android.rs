//! 呼叫 Android 端的 CopyCBridge（Kotlin）：寫入剪貼簿、顯示通知、開關背景服務、區域網路設定。
//! App 在背景（只剩背景服務）時也能用，因為用的是 Application context，不是畫面。
//! 桌面上開發時這些都是空操作。

#[cfg(target_os = "android")]
mod imp {
    use jni::{
        objects::{JClass, JObject, JValue},
        JNIEnv, JavaVM,
    };

    const BRIDGE: &str = "top.dreamsworld.copyc.CopyCBridge";

    /// 取得 CopyCBridge 類別後執行 `f`。必須用 App 的 ClassLoader 載入：
    /// Rust 自己開的執行緒用 FindClass 只找得到系統類別。
    fn with_bridge<T>(f: impl FnOnce(&mut JNIEnv, &JClass, &JObject) -> jni::errors::Result<T>) -> Option<T> {
        let ctx = ndk_context::android_context();
        let vm = unsafe { JavaVM::from_raw(ctx.vm().cast()) }.ok()?;
        let mut env = vm.attach_current_thread().ok()?;
        // tao 放進 ndk_context 的是 Application context（全域參照），App 存活期間都有效
        let context = unsafe { JObject::from_raw(ctx.context().cast()) };
        let result = (|| {
            let loader = env.call_method(&context, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])?.l()?;
            let name = env.new_string(BRIDGE)?;
            let class = env
                .call_method(&loader, "loadClass", "(Ljava/lang/String;)Ljava/lang/Class;", &[JValue::Object(&name)])?
                .l()?;
            let class = JClass::from(class);
            f(&mut env, &class, &context)
        })();
        if env.exception_check().unwrap_or(false) {
            let _ = env.exception_describe();
            let _ = env.exception_clear();
        }
        result.ok()
    }

    pub fn set_clipboard(text: &str) -> bool {
        with_bridge(|env, class, ctx| {
            let s = env.new_string(text)?;
            env.call_static_method(
                class,
                "setClipboard",
                "(Landroid/content/Context;Ljava/lang/String;)V",
                &[JValue::Object(ctx), JValue::Object(&s)],
            )?;
            Ok(())
        })
        .is_some()
    }

    /// 有新裝置想加入帳號（App 不在前景時）：通知使用者打開 App 核准。
    pub fn notify_key_request(name: &str) {
        let _ = with_bridge(|env, class, ctx| {
            let name = env.new_string(name)?;
            env.call_static_method(
                class,
                "notifyKeyRequest",
                "(Landroid/content/Context;Ljava/lang/String;)V",
                &[JValue::Object(ctx), JValue::Object(&name)],
            )?;
            Ok(())
        });
    }

    /// App 在背景時出錯：通知使用者（點了打開 App 再詢問要不要回報）。
    pub fn notify_problem() {
        with_bridge(|env, class, ctx| {
            env.call_static_method(class, "notifyProblem", "(Landroid/content/Context;)V", &[JValue::Object(ctx)])?;
            Ok(())
        });
    }

    fn string_call(name: &str, sig: &str, with_ctx: bool) -> Option<String> {
        with_bridge(|env, class, ctx| {
            let args: &[JValue] = if with_ctx { &[JValue::Object(ctx)] } else { &[] };
            let obj = env.call_static_method(class, name, sig, args)?.l()?;
            let jstr = jni::objects::JString::from(obj);
            let text = String::from(env.get_string(&jstr)?);
            Ok(text)
        })
    }

    /// 「Android 14 (SDK 34); Xiaomi 21081111RG」
    pub fn os_version() -> Option<String> {
        string_call("osVersion", "()Ljava/lang/String;", false)
    }

    /// Kotlin 當機紀錄檔的位置。
    pub fn crash_file() -> Option<String> {
        string_call("crashFile", "(Landroid/content/Context;)Ljava/lang/String;", true)
    }

    pub fn notify_received(device: &str, preview: &str) {
        with_bridge(|env, class, ctx| {
            let d = env.new_string(device)?;
            let p = env.new_string(preview)?;
            env.call_static_method(
                class,
                "notifyReceived",
                "(Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;)V",
                &[JValue::Object(ctx), JValue::Object(&d), JValue::Object(&p)],
            )?;
            Ok(())
        });
    }

    pub fn set_background(on: bool) {
        with_bridge(|env, class, ctx| {
            env.call_static_method(
                class,
                "setBackground",
                "(Landroid/content/Context;Z)V",
                &[JValue::Object(ctx), JValue::Bool(u8::from(on))],
            )?;
            Ok(())
        });
    }

    pub fn set_multicast(on: bool) {
        with_bridge(|env, class, ctx| {
            env.call_static_method(
                class,
                "setMulticast",
                "(Landroid/content/Context;Z)V",
                &[JValue::Object(ctx), JValue::Bool(u8::from(on))],
            )?;
            Ok(())
        });
    }

    /// 把收到的檔案存到「下載/CopyC」（圖片存到「圖片/CopyC」），回傳 content:// URI。
    pub fn save_received(path: &std::path::Path, name: &str) -> Option<String> {
        with_bridge(|env, class, ctx| {
            let p = env.new_string(path.to_string_lossy())?;
            let n = env.new_string(name)?;
            let obj = env
                .call_static_method(
                    class,
                    "saveReceived",
                    "(Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;",
                    &[JValue::Object(ctx), JValue::Object(&p), JValue::Object(&n)],
                )?
                .l()?;
            if obj.is_null() {
                return Ok(None);
            }
            let jstr = jni::objects::JString::from(obj);
            let saved = String::from(env.get_string(&jstr)?);
            Ok(Some(saved))
        })
        .flatten()
    }

    /// 收到檔案的通知：點一下打開。
    pub fn notify_file(device: &str, name: &str, uri: &str) {
        with_bridge(|env, class, ctx| {
            let d = env.new_string(device)?;
            let n = env.new_string(name)?;
            let u = env.new_string(uri)?;
            env.call_static_method(
                class,
                "notifyFile",
                "(Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)V",
                &[JValue::Object(ctx), JValue::Object(&d), JValue::Object(&n), JValue::Object(&u)],
            )?;
            Ok(())
        });
    }

    /// 有檔案經由 Google Drive 傳來：通知一下，點一下打開 App 下載。
    pub fn notify_incoming(device: &str, name: &str) {
        with_bridge(|env, class, ctx| {
            let d = env.new_string(device)?;
            let n = env.new_string(name)?;
            env.call_static_method(
                class,
                "notifyIncoming",
                "(Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;)V",
                &[JValue::Object(ctx), JValue::Object(&d), JValue::Object(&n)],
            )?;
            Ok(())
        });
    }

    /// 藍牙近距離互傳：開始（或用新的暗號重新開始）廣播。沒有權限、沒有藍牙或藍牙關著時回傳 false。
    pub fn ble_start(token: &[u8]) -> bool {
        with_bridge(|env, class, ctx| {
            let t = env.byte_array_from_slice(token)?;
            env.call_static_method(class, "bleStart", "(Landroid/content/Context;[B)Z", &[JValue::Object(ctx), JValue::Object(&t)])?.z()
        })
        .unwrap_or(false)
    }

    pub fn ble_stop() {
        with_bridge(|env, class, _| {
            env.call_static_method(class, "bleStop", "()V", &[])?;
            Ok(())
        });
    }

    /// 送一塊給用藍牙連著的電腦（Kotlin 那邊排隊依序送出）。
    pub fn ble_notify(address: &str, frame: &[u8]) {
        with_bridge(|env, class, _| {
            let a = env.new_string(address)?;
            let f = env.byte_array_from_slice(frame)?;
            env.call_static_method(class, "bleNotify", "(Ljava/lang/String;[B)V", &[JValue::Object(&a), JValue::Object(&f)])?;
            Ok(())
        });
    }

    /// ANDROID_ID（每支手機、每個簽章金鑰各一個；重裝 App 不變）。
    pub fn hardware_id() -> Option<String> {
        with_bridge(|env, class, ctx| {
            let obj = env
                .call_static_method(class, "hardwareId", "(Landroid/content/Context;)Ljava/lang/String;", &[JValue::Object(ctx)])?
                .l()?;
            let jstr = jni::objects::JString::from(obj);
            let id = String::from(env.get_string(&jstr)?);
            Ok(id)
        })
    }

    pub fn device_name() -> Option<String> {
        with_bridge(|env, class, _| {
            let obj = env.call_static_method(class, "deviceName", "()Ljava/lang/String;", &[])?.l()?;
            let jstr = jni::objects::JString::from(obj);
            let name = String::from(env.get_string(&jstr)?);
            Ok(name)
        })
    }
}

#[cfg(not(target_os = "android"))]
mod imp {
    pub fn set_clipboard(_text: &str) -> bool {
        false
    }
    pub fn notify_received(_device: &str, _preview: &str) {}
    pub fn set_background(_on: bool) {}
    pub fn notify_problem() {}
    pub fn notify_key_request(_name: &str) {}
    pub fn os_version() -> Option<String> {
        None
    }
    pub fn crash_file() -> Option<String> {
        None
    }
    pub fn ble_start(_token: &[u8]) -> bool {
        false
    }
    pub fn ble_stop() {}
    pub fn ble_notify(_address: &str, _frame: &[u8]) {}
    pub fn set_multicast(_on: bool) {}
    pub fn device_name() -> Option<String> {
        None
    }
    pub fn hardware_id() -> Option<String> {
        None
    }
    /// 電腦上開發時：直接複製到暫存資料夾。
    pub fn save_received(path: &std::path::Path, name: &str) -> Option<String> {
        let dest = std::env::temp_dir().join(name);
        std::fs::copy(path, &dest).ok()?;
        Some(dest.to_string_lossy().into_owned())
    }
    pub fn notify_file(_device: &str, _name: &str, _uri: &str) {}
    pub fn notify_incoming(_device: &str, _name: &str) {}
}

pub use imp::*;
