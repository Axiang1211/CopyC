//! 會員支持（Android）：Google Play 帳單系統。
//!
//! 購買畫面由 Android 原生外掛（BillingPlugin.kt）處理；買完拿到的購買憑證交給 CopyC 伺服器，
//! 伺服器向 Google 確認是真的、是這個帳號買的，記錄金額、消耗（一次性）或確認收到（訂閱），
//! 再回傳新的會員等級。App 自己不消耗、不確認，所以沒交給伺服器的購買下次還找得到（[`restore`]）。

use crate::cloud::{Cloud, CloudError};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, Runtime};

#[cfg(target_os = "android")]
use crate::cloud::account;

/// 一次性支持 US$0.99、1.99、2.99、4.99
pub const ONCE: [&str; 4] = [
    "top.dreamsworld.copyc.tip.1",
    "top.dreamsworld.copyc.tip.2",
    "top.dreamsworld.copyc.tip.3",
    "top.dreamsworld.copyc.tip.4",
];
/// 每月支持 US$0.99、1.99、2.99
pub const MONTHLY: [&str; 3] = [
    "top.dreamsworld.copyc.monthly.1",
    "top.dreamsworld.copyc.monthly.2",
    "top.dreamsworld.copyc.monthly.3",
];

/// Android 端的帳單外掛；桌面上開發時沒有。
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub struct Billing<R: Runtime>(#[allow(dead_code)] pub tauri::plugin::PluginHandle<R>);

pub fn plugin<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("billing")
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            {
                let handle = api.register_android_plugin("top.dreamsworld.copyc", "BillingPlugin")?;
                app.manage(Billing(handle));
            }
            #[cfg(not(target_os = "android"))]
            let _ = (app, api);
            Ok(())
        })
        .build()
}

/// 給畫面的錯誤代碼。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum StoreError {
    /// 使用者關掉購買畫面
    Cancelled,
    /// 這台裝置不能用 Google Play 付款（沒有 Play 商店、地區不支援），或商品還沒上架
    StoreUnavailable,
    /// 付款還在處理中（例如超商付款）：完成後打開會員中心就會記上
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    Pending,
    /// 已經訂閱這個方案
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    Owned,
    /// 這筆購買屬於另一個 CopyC 帳號
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    OtherAccount,
    /// 要先登入 CopyC 帳號
    SignedOut,
    /// 伺服器還沒開放（或還沒設定 Google Play）
    Unavailable,
    RateLimited,
    Network,
    /// 已付款，但伺服器暫時沒辦法向 Google 確認：之後打開 App 會自動補記
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    Verifying,
    Failed,
}

impl From<CloudError> for StoreError {
    fn from(e: CloudError) -> Self {
        match e {
            CloudError::SignedOut => StoreError::SignedOut,
            CloudError::Unavailable => StoreError::Unavailable,
            CloudError::RateLimited => StoreError::RateLimited,
            CloudError::Cancelled => StoreError::Cancelled,
            _ => StoreError::Network,
        }
    }
}

#[cfg(target_os = "android")]
impl From<account::ApiError> for StoreError {
    fn from(e: account::ApiError) -> Self {
        use account::ApiError;
        match e {
            ApiError::Conflict(code) if code == "pending" => StoreError::Pending,
            ApiError::Conflict(code) if code == "other_account" => StoreError::OtherAccount,
            ApiError::Conflict(code) if code == "upstream" => StoreError::Verifying,
            ApiError::Conflict(_) => StoreError::Failed,
            ApiError::SignedOut => StoreError::SignedOut,
            ApiError::Unavailable => StoreError::Unavailable,
            ApiError::RateLimited => StoreError::RateLimited,
            ApiError::Network => StoreError::Network,
        }
    }
}

/// 商品與當地價格（例如 RM4.49）。後台還沒建立的商品不會出現。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Product {
    pub id: String,
    pub price: String,
    pub subscription: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct ProductsArgs {
    inapp: Vec<String>,
    subs: Vec<String>,
}

#[derive(Deserialize)]
#[allow(dead_code)]
struct ProductsOut {
    products: Vec<Product>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct BuyArgs {
    product_id: String,
    subscription: bool,
    account_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct PurchaseOut {
    token: String,
    product_id: String,
    #[serde(default)]
    pending: bool,
}

#[derive(Deserialize)]
#[allow(dead_code)]
struct UnfinishedOut {
    purchases: Vec<PurchaseOut>,
}

#[cfg(target_os = "android")]
fn plugin_error(e: tauri::plugin::mobile::PluginInvokeError) -> StoreError {
    use tauri::plugin::mobile::PluginInvokeError;
    match e {
        PluginInvokeError::InvokeRejected(r) => match r.code.as_deref() {
            Some("cancelled") => StoreError::Cancelled,
            Some("owned") => StoreError::Owned,
            Some("unavailable") | Some("unknown") => StoreError::StoreUnavailable,
            _ => StoreError::Failed,
        },
        _ => StoreError::Failed,
    }
}

#[cfg(target_os = "android")]
fn billing(app: &AppHandle) -> Result<tauri::State<'_, Billing<tauri::Wry>>, StoreError> {
    app.try_state::<Billing<tauri::Wry>>().ok_or(StoreError::StoreUnavailable)
}

pub async fn products(app: &AppHandle) -> Result<Vec<Product>, StoreError> {
    #[cfg(target_os = "android")]
    {
        let args = ProductsArgs { inapp: ONCE.map(String::from).to_vec(), subs: MONTHLY.map(String::from).to_vec() };
        let out = billing(app)?.0.run_mobile_plugin_async::<ProductsOut>("products", args).await.map_err(plugin_error)?;
        Ok(out.products)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Err(StoreError::StoreUnavailable)
    }
}

/// CopyC 帳號 ID（購買時交給 Google，伺服器用來比對）。
fn account_id(cloud: &Cloud) -> Result<String, StoreError> {
    cloud.account.lock().as_ref().and_then(|a| a.id.clone()).ok_or(StoreError::SignedOut)
}

/// 購買：打開 Google Play 的付款畫面，付款完成後交給伺服器確認，更新會員等級。
pub async fn buy(app: &AppHandle, product: &str) -> Result<(), StoreError> {
    let subscription = MONTHLY.contains(&product);
    if !subscription && !ONCE.contains(&product) {
        return Err(StoreError::Failed);
    }
    let cloud = app.state::<Cloud>();
    let id = account_id(&cloud)?;
    // 先確定 CopyC 登入還有效，免得付了款卻交不出去
    cloud.copyc_access().await?;
    #[cfg(target_os = "android")]
    {
        let launch = || {
            let args = BuyArgs { product_id: product.to_string(), subscription, account_id: id.clone() };
            async move { billing(app)?.0.run_mobile_plugin_async::<PurchaseOut>("buy", args).await.map_err(plugin_error) }
        };
        let out = match launch().await {
            // 一次性商品「已擁有」：上一筆還沒交給伺服器（所以還沒消耗）。先補交，再買一次。
            Err(StoreError::Owned) if !subscription => {
                restore(app).await?;
                launch().await?
            }
            other => other?,
        };
        if out.pending {
            return Err(StoreError::Pending);
        }
        match submit(&cloud, &out).await {
            Ok(()) => Ok(()),
            Err(e @ (StoreError::OtherAccount | StoreError::SignedOut)) => Err(e),
            // 已經付款，只是暫時沒記上：之後打開 App 會自動補交
            Err(_) => Err(StoreError::Verifying),
        }
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = id;
        Err(StoreError::StoreUnavailable)
    }
}

#[cfg(target_os = "android")]
async fn submit(cloud: &Cloud, p: &PurchaseOut) -> Result<(), StoreError> {
    let access = cloud.copyc_access().await?;
    let info = account::purchase(&cloud.http, &access, "google", &p.product_id, &p.token).await?;
    cloud.apply_account(info);
    Ok(())
}

/// 已付款但還沒交給伺服器的購買（例如付款後 App 被關掉、超商付款完成）：補交。回傳補上的筆數。
pub async fn restore(app: &AppHandle) -> Result<usize, StoreError> {
    let cloud = app.state::<Cloud>();
    account_id(&cloud)?;
    #[cfg(target_os = "android")]
    {
        let out = billing(app)?
            .0
            .run_mobile_plugin_async::<UnfinishedOut>("unfinished", serde_json::json!({}))
            .await
            .map_err(plugin_error)?;
        let mut done = 0;
        for p in out.purchases.iter().filter(|p| !p.pending) {
            match submit(&cloud, p).await {
                Ok(()) => done += 1,
                // 別的帳號的購買（同一個 Google Play 帳號登入過另一個 CopyC 帳號）：略過
                Err(StoreError::OtherAccount | StoreError::Pending | StoreError::Failed) => {}
                Err(e) => return Err(e),
            }
        }
        Ok(done)
    }
    #[cfg(not(target_os = "android"))]
    Ok(0)
}

/// 這個 Google Play 帳號目前的訂閱。`auto_renewing` 為 false：已取消，這一期結束後停止。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Subscription {
    pub product_id: String,
    #[serde(default)]
    pub auto_renewing: bool,
}

#[derive(Deserialize)]
#[allow(dead_code)]
struct SubscriptionsOut {
    subscriptions: Vec<Subscription>,
}

pub async fn subscriptions(app: &AppHandle) -> Result<Vec<Subscription>, StoreError> {
    #[cfg(target_os = "android")]
    {
        let out = billing(app)?
            .0
            .run_mobile_plugin_async::<SubscriptionsOut>("subscriptions", serde_json::json!({}))
            .await
            .map_err(plugin_error)?;
        Ok(out.subscriptions.into_iter().filter(|s| MONTHLY.contains(&s.product_id.as_str())).collect())
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Ok(Vec::new())
    }
}
