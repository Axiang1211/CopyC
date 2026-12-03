//! CopyC 帳號 API 的用戶端（伺服器在 worker/auth.js）。電腦版與 Android 共用（#[path]）。
//!
//! 一個 CopyC 帳號可以綁定 Google 與 Apple，用任何一個登入都是同一個帳號。登入後每台裝置有一個
//! 長效 token（refresh）與一小時的存取 token（access）；存取 token 用來連即時同步與呼叫下面的 API。

use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::json;

pub const API: &str = "https://www.copyc.app.dreamsworld.top";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApiError {
    /// 伺服器還沒開放帳號功能（或 Apple 登入還沒設定）
    Unavailable,
    /// token 失效、帳號已刪除，或一次性代碼無效
    SignedOut,
    /// 衝突：例如這個 Google／Apple 帳號已經屬於另一個 CopyC 帳號（內容是伺服器的錯誤代碼）
    Conflict(String),
    RateLimited,
    Network,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Identity {
    pub provider: String,
    #[serde(default)]
    pub email: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountInfo {
    pub id: String,
    /// 帳號目前加密金鑰的指紋；還沒有任何裝置設定過就是 None
    #[serde(default)]
    pub key_id: Option<String>,
    #[serde(default)]
    pub identities: Vec<Identity>,
    /// 會員等級：free、plus、pro、max（依累計支持金額，伺服器計算）
    #[serde(default = "free")]
    pub tier: String,
    /// 累計支持金額（美元標價，美分）
    #[serde(default)]
    pub spent_cents: u64,
}

fn free() -> String {
    "free".into()
}

impl AccountInfo {
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn has(&self, provider: &str) -> bool {
        self.identities.iter().any(|i| i.provider == provider)
    }

    /// 顯示用的 email：優先用 Google 的，其次 Apple。
    pub fn email(&self) -> Option<String> {
        ["google", "apple"]
            .iter()
            .find_map(|p| self.identities.iter().find(|i| i.provider == *p).and_then(|i| i.email.clone()))
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub access: String,
    /// 只有登入（不是換新存取 token）時才有
    #[serde(default)]
    pub refresh: Option<String>,
    pub expires_in: u64,
    pub account: AccountInfo,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PendingRequest {
    pub id: String,
    pub device: String,
    pub name: String,
    pub platform: String,
    pub r#pub: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RequestState {
    pub status: String,
    #[serde(default)]
    pub r#pub: Option<String>,
    #[serde(default)]
    pub sealed: Option<String>,
}

/// 伺服器也會回傳驗證碼，但 App 一律用自己的公鑰在本機計算（見 handover::verification_code）。
#[derive(Debug, Clone, Deserialize)]
pub struct NewRequest {
    pub id: String,
}

#[derive(Deserialize)]
struct ErrorBody {
    #[serde(default)]
    error: String,
}

async fn send<T: DeserializeOwned>(req: reqwest::RequestBuilder) -> Result<T, ApiError> {
    read(req.send().await.map_err(|_| ApiError::Network)?).await
}

async fn read<T: DeserializeOwned>(resp: reqwest::Response) -> Result<T, ApiError> {
    let status = resp.status().as_u16();
    if (200..300).contains(&status) {
        return resp.json::<T>().await.map_err(|_| ApiError::Network);
    }
    let error = resp.json::<ErrorBody>().await.map(|b| b.error).unwrap_or_default();
    Err(match status {
        401 => ApiError::SignedOut,
        // 舊版伺服器沒有帳號功能時也是 404
        404 | 503 => ApiError::Unavailable,
        409 => ApiError::Conflict(error),
        429 => ApiError::RateLimited,
        _ => ApiError::Network,
    })
}

fn post(http: &reqwest::Client, path: &str, access: Option<&str>, body: serde_json::Value) -> reqwest::RequestBuilder {
    let req = http.post(format!("{API}{path}")).json(&body);
    match access {
        Some(a) => req.bearer_auth(a),
        None => req,
    }
}

/// 伺服器有沒有開放「用 Apple 登入」（先問，免得打開的網頁只顯示「尚未開放」）。
pub async fn apple_available(http: &reqwest::Client) -> Result<bool, ApiError> {
    #[derive(Deserialize)]
    struct Config {
        #[serde(default)]
        apple: bool,
    }
    send::<Config>(http.get(format!("{API}/api/auth/config"))).await.map(|c| c.apple)
}

/// 用 Google 登入（電腦版送 id_token、Android 送 access token）。
pub async fn sign_in_google(http: &reqwest::Client, token: &str, device: &str) -> Result<Session, ApiError> {
    send(post(http, "/api/auth/google", None, json!({ "token": token, "device": device }))).await
}

/// Apple 網頁登入完成後，用一次性代碼換 token。
pub async fn exchange(http: &reqwest::Client, code: &str, device: &str) -> Result<Session, ApiError> {
    send(post(http, "/api/auth/exchange", None, json!({ "code": code, "device": device }))).await
}

pub async fn refresh(http: &reqwest::Client, refresh: &str) -> Result<Session, ApiError> {
    send(post(http, "/api/auth/refresh", None, json!({ "refresh": refresh }))).await
}

pub async fn sign_out(http: &reqwest::Client, refresh: &str) {
    let _ = send::<serde_json::Value>(post(http, "/api/auth/signout", None, json!({ "refresh": refresh }))).await;
}

#[derive(Deserialize)]
struct AccountOut {
    account: AccountInfo,
}

pub async fn account(http: &reqwest::Client, access: &str) -> Result<AccountInfo, ApiError> {
    send::<AccountOut>(http.get(format!("{API}/api/account")).bearer_auth(access)).await.map(|a| a.account)
}

pub async fn link_google(http: &reqwest::Client, access: &str, token: &str) -> Result<AccountInfo, ApiError> {
    send::<AccountOut>(post(http, "/api/account/link/google", Some(access), json!({ "token": token })))
        .await
        .map(|a| a.account)
}

/// 綁定 Apple 前先拿一張票，再用 [`apple_start_url`] 打開網頁。
pub async fn link_ticket(http: &reqwest::Client, access: &str) -> Result<String, ApiError> {
    #[derive(Deserialize)]
    struct Ticket {
        ticket: String,
    }
    send::<Ticket>(post(http, "/api/account/link-ticket", Some(access), json!({}))).await.map(|t| t.ticket)
}

pub async fn unlink(http: &reqwest::Client, access: &str, provider: &str) -> Result<AccountInfo, ApiError> {
    send::<AccountOut>(post(http, "/api/account/unlink", Some(access), json!({ "provider": provider })))
        .await
        .map(|a| a.account)
}

/// 記錄這把金鑰的指紋。`force` 時取代伺服器上不同的指紋（使用者確認重設，或 Google Drive 上的金鑰）。
/// 回傳伺服器上目前的指紋：和送出的一樣代表成功。
pub async fn set_key(http: &reqwest::Client, access: &str, key_id: &str, force: bool) -> Result<String, ApiError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Out {
        key_id: Option<String>,
    }
    let req = post(http, "/api/account/key", Some(access), json!({ "keyId": key_id, "force": force }));
    let resp = req.send().await.map_err(|_| ApiError::Network)?;
    match resp.status().as_u16() {
        200 | 409 => resp.json::<Out>().await.map_err(|_| ApiError::Network).map(|o| o.key_id.unwrap_or_default()),
        401 => Err(ApiError::SignedOut),
        404 | 503 => Err(ApiError::Unavailable),
        429 => Err(ApiError::RateLimited),
        _ => Err(ApiError::Network),
    }
}

pub async fn request_key(
    http: &reqwest::Client,
    access: &str,
    device: &str,
    name: &str,
    platform: &str,
    public: &str,
) -> Result<NewRequest, ApiError> {
    let body = json!({ "device": device, "name": name, "platform": platform, "pub": public });
    send(post(http, "/api/account/key-requests", Some(access), body)).await
}

pub async fn key_request(http: &reqwest::Client, access: &str, id: &str) -> Result<RequestState, ApiError> {
    send(http.get(format!("{API}/api/account/key-requests/{id}")).bearer_auth(access)).await
}

pub async fn pending_requests(http: &reqwest::Client, access: &str) -> Result<Vec<PendingRequest>, ApiError> {
    #[derive(Deserialize)]
    struct Out {
        requests: Vec<PendingRequest>,
    }
    send::<Out>(http.get(format!("{API}/api/account/key-requests")).bearer_auth(access)).await.map(|o| o.requests)
}

/// 核准（附上加密後的金鑰）或拒絕。
pub async fn answer(
    http: &reqwest::Client,
    access: &str,
    id: &str,
    device: &str,
    grant: Option<(String, String)>,
) -> Result<(), ApiError> {
    let body = match grant {
        Some((public, sealed)) => json!({ "action": "grant", "device": device, "pub": public, "sealed": sealed }),
        None => json!({ "action": "deny", "device": device }),
    };
    send::<serde_json::Value>(post(http, &format!("/api/account/key-requests/{id}"), Some(access), body)).await.map(|_| ())
}

pub async fn delete(http: &reqwest::Client, access: &str) -> Result<(), ApiError> {
    send::<serde_json::Value>(http.delete(format!("{API}/api/account")).bearer_auth(access)).await.map(|_| ())
}

/// 商店買完後把購買憑證交給伺服器：伺服器向商店確認、記錄，回傳更新後的帳號（會員等級）。
/// `store` 目前是 "google"（Android）。伺服器的錯誤代碼（pending、other_account…）在 Conflict 裡。
#[allow(dead_code)] // 電腦版之後接 Microsoft Store／App Store 時使用
pub async fn purchase(http: &reqwest::Client, access: &str, store: &str, product: &str, token: &str) -> Result<AccountInfo, ApiError> {
    let resp = post(http, "/api/account/purchase", Some(access), json!({ "store": store, "productId": product, "token": token }))
        .send()
        .await
        .map_err(|_| ApiError::Network)?;
    // 伺服器暫時無法向商店確認（例如 Google 的權限還沒生效）：購買還在，之後補交
    if resp.status().as_u16() == 502 {
        return Err(ApiError::Conflict("upstream".into()));
    }
    read::<AccountOut>(resp).await.map(|a| a.account)
}

/// Windows 商店版：換 Store ID 金鑰用的票（伺服器向 Microsoft 要的 Azure AD token）。
#[derive(Debug, Clone, Deserialize)]
#[allow(dead_code)]
pub struct StoreTickets {
    pub collections: String,
    pub purchase: String,
    /// 換金鑰時要填的使用者 ID（就是 CopyC 帳號 ID）
    pub user: String,
}

#[allow(dead_code)] // 只有 Windows 商店版用
pub async fn ms_tickets(http: &reqwest::Client, access: &str) -> Result<StoreTickets, ApiError> {
    send(post(http, "/api/account/store/microsoft/tickets", Some(access), json!({}))).await
}

/// 目前的每月支持（Microsoft Store）。`auto_renew` 為 false：已取消，這一期結束後停止。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoreSubscription {
    pub product_id: String,
    #[serde(default)]
    pub ends_at: u64,
    #[serde(default = "yes")]
    pub auto_renew: bool,
}

fn yes() -> bool {
    true
}

/// Windows 商店版：交出 Store ID 金鑰，伺服器向 Microsoft 對帳（記錄、消耗），回傳帳號與目前的訂閱。
#[allow(dead_code)]
pub async fn ms_sync(
    http: &reqwest::Client,
    access: &str,
    key: &str,
    purchase_key: &str,
) -> Result<(AccountInfo, Option<StoreSubscription>), ApiError> {
    #[derive(Deserialize)]
    struct Out {
        account: AccountInfo,
        #[serde(default)]
        subscription: Option<StoreSubscription>,
    }
    let resp = post(http, "/api/account/purchase", Some(access), json!({ "store": "microsoft", "key": key, "purchaseKey": purchase_key }))
        .send()
        .await
        .map_err(|_| ApiError::Network)?;
    if resp.status().as_u16() == 502 {
        return Err(ApiError::Conflict("upstream".into()));
    }
    read::<Out>(resp).await.map(|o| (o.account, o.subscription))
}

/// 用 Apple 登入（或綁定 Apple）的網頁。`ret` 是登入完成後跳回來的地方（本機回呼或 copyc://auth）。
pub fn apple_start_url(ret: &str, state: &str, ticket: Option<&str>) -> String {
    let mut url = reqwest::Url::parse(&format!("{API}/auth/apple/start")).expect("valid URL");
    url.query_pairs_mut().append_pair("ret", ret).append_pair("s", state);
    if let Some(t) = ticket {
        url.query_pairs_mut().append_pair("ticket", t);
    }
    url.into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_the_server_account_view() {
        let a: AccountInfo = serde_json::from_str(
            r#"{"id":"a1","keyId":null,"identities":[{"provider":"apple","email":"x@privaterelay.appleid.com"},{"provider":"google","email":"me@gmail.com"}]}"#,
        )
        .unwrap();
        assert!(a.has("google") && a.has("apple"));
        assert_eq!(a.email().as_deref(), Some("me@gmail.com"));
        assert_eq!(a.key_id, None);
    }

    #[test]
    fn apple_start_url_carries_return_and_state() {
        let url = apple_start_url("http://127.0.0.1:5000/apple", "abcDEF123_", Some("v1.x.y"));
        assert!(url.starts_with("https://www.copyc.app.dreamsworld.top/auth/apple/start?"));
        assert!(url.contains("ret=http%3A%2F%2F127.0.0.1%3A5000%2Fapple"));
        assert!(url.contains("s=abcDEF123_"));
        assert!(url.contains("ticket=v1.x.y"));
    }
}
