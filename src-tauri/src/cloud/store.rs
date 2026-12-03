//! 會員支持（Windows 的 Microsoft Store 版）。
//!
//! 購買畫面由 Windows 的 Microsoft Store 處理（StoreContext）。買完後 App 向伺服器拿一張票，
//! 換到這個 Microsoft 帳號的 Store ID 金鑰（裡面記著 CopyC 帳號 ID）交給伺服器；
//! 伺服器用金鑰向 Microsoft 查購買紀錄，記錄金額、消耗一次性的附加元件（之後可以再買），回傳新的會員等級。
//! 沒交給伺服器的購買（例如買完網路斷了）下次打開會員中心時會再對帳一次。

use super::account::{self, ApiError, StoreSubscription};
use super::{Cloud, CloudError};
use crate::platform;
use parking_lot::Mutex;
use serde::Serialize;

/// 一次性支持 US$0.99、1.99、2.99、4.99
const ONCE: [&str; 4] = [
    "top.dreamsworld.copyc.tip.1",
    "top.dreamsworld.copyc.tip.2",
    "top.dreamsworld.copyc.tip.3",
    "top.dreamsworld.copyc.tip.4",
];
/// 每月支持 US$0.99、1.99、2.99
const MONTHLY: [&str; 3] = [
    "top.dreamsworld.copyc.monthly.1",
    "top.dreamsworld.copyc.monthly.2",
    "top.dreamsworld.copyc.monthly.3",
];

/// 給畫面的商品與當地價格。
#[derive(Debug, Clone, Serialize)]
pub struct Product {
    pub id: String,
    pub price: String,
    pub subscription: bool,
}

/// 給畫面的錯誤代碼。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum StoreError {
    /// 使用者關掉購買畫面
    Cancelled,
    /// 不是 Microsoft Store 版、沒登入 Microsoft Store，或附加元件還沒上架
    StoreUnavailable,
    /// 要先登入 CopyC 帳號
    SignedOut,
    /// 伺服器還沒開放（或還沒設定 Microsoft Store）
    Unavailable,
    /// 已付款，但伺服器暫時沒辦法向 Microsoft 確認：下次打開會員中心會再對帳
    Verifying,
    /// 這個 Microsoft 帳號的購買屬於另一個 CopyC 帳號
    OtherAccount,
    RateLimited,
    Network,
    Failed,
}

impl From<CloudError> for StoreError {
    fn from(e: CloudError) -> Self {
        match e {
            CloudError::SignedOut => StoreError::SignedOut,
            CloudError::Unavailable => StoreError::Unavailable,
            CloudError::RateLimited => StoreError::RateLimited,
            _ => StoreError::Network,
        }
    }
}

impl From<ApiError> for StoreError {
    fn from(e: ApiError) -> Self {
        match e {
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

/// 商店上的附加元件：產品 ID → 商店 ID（購買時用）。
static ADDONS: Mutex<Vec<(String, String)>> = Mutex::new(Vec::new());

fn known(id: &str) -> bool {
    ONCE.contains(&id) || MONTHLY.contains(&id)
}

/// 背景執行緒跑會阻塞的 WinRT 呼叫。
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| e.to_string())?
}

async fn load_addons() -> Result<Vec<platform::StoreAddon>, StoreError> {
    if platform::channel() != "msstore" {
        return Err(StoreError::StoreUnavailable);
    }
    let list = blocking(|| platform::store_addons().map_err(|e| e.to_string())).await.map_err(|e| {
        eprintln!("copyc: 讀不到 Microsoft Store 的附加元件：{e}");
        StoreError::StoreUnavailable
    })?;
    let list: Vec<_> = list.into_iter().filter(|a| known(&a.id)).collect();
    *ADDONS.lock() = list.iter().map(|a| (a.id.clone(), a.store_id.clone())).collect();
    Ok(list)
}

impl Cloud {
    fn copyc_account_id(&self) -> Result<String, StoreError> {
        self.account.lock().as_ref().and_then(|a| a.id.clone()).ok_or(StoreError::SignedOut)
    }

    /// 附加元件與當地價格（例如 RM4.49）。商店還沒上架的不會出現。
    pub async fn store_products(&self) -> Result<Vec<Product>, StoreError> {
        Ok(load_addons()
            .await?
            .into_iter()
            .map(|a| Product { id: a.id, price: a.price, subscription: a.subscription })
            .collect())
    }

    /// 購買：打開 Microsoft Store 的付款畫面（掛在 owner 視窗上），付款後向伺服器對帳。
    pub async fn store_buy(&self, owner: isize, product: &str) -> Result<Option<StoreSubscription>, StoreError> {
        if !known(product) {
            return Err(StoreError::Failed);
        }
        self.copyc_account_id()?;
        // 先確定 CopyC 登入還有效，免得付了款卻交不出去
        self.copyc_access().await?;
        let subscription = MONTHLY.contains(&product);
        let mut store_id = ADDONS.lock().iter().find(|(id, _)| id == product).map(|(_, s)| s.clone());
        if store_id.is_none() {
            load_addons().await?;
            store_id = ADDONS.lock().iter().find(|(id, _)| id == product).map(|(_, s)| s.clone());
        }
        let store_id = store_id.ok_or(StoreError::StoreUnavailable)?;
        let purchase = |sid: String| blocking(move || platform::store_purchase(owner, &sid).map_err(|e| e.to_string()));
        let mut status = purchase(store_id.clone()).await.map_err(|e| {
            eprintln!("copyc: Microsoft Store 購買失敗：{e}");
            StoreError::StoreUnavailable
        })?;
        // 一次性的「已擁有」：上一筆還沒交給伺服器（所以還沒消耗）。先對帳，再買一次。
        if status == 1 && !subscription {
            self.store_sync().await?;
            status = purchase(store_id).await.map_err(|_| StoreError::StoreUnavailable)?;
        }
        match status {
            0 | 1 => {}
            2 => return Err(StoreError::Cancelled),
            3 => return Err(StoreError::Network),
            _ => return Err(StoreError::Failed),
        }
        match self.store_sync().await {
            Ok(sub) => Ok(sub),
            Err(e @ (StoreError::OtherAccount | StoreError::SignedOut)) => Err(e),
            // 已經付款，只是暫時沒記上：下次打開會員中心會再對帳
            Err(_) => Err(StoreError::Verifying),
        }
    }

    /// 向伺服器對帳一次：記上還沒記的購買、消耗一次性的、回傳目前的每月支持。
    pub async fn store_sync(&self) -> Result<Option<StoreSubscription>, StoreError> {
        if platform::channel() != "msstore" {
            return Err(StoreError::StoreUnavailable);
        }
        self.copyc_account_id()?;
        let access = self.copyc_access().await?;
        let tickets = account::ms_tickets(&self.http, &access).await?;
        let (key, purchase_key) =
            blocking(move || platform::store_keys(&tickets.collections, &tickets.purchase, &tickets.user).map_err(|e| e.to_string()))
                .await
                .map_err(|e| {
                    eprintln!("copyc: 換不到 Microsoft Store 的金鑰：{e}");
                    StoreError::StoreUnavailable
                })?;
        let (info, sub) = account::ms_sync(&self.http, &access, &key, &purchase_key).await?;
        self.apply_account(info);
        Ok(sub)
    }
}
