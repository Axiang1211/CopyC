# 錯誤回報：伺服器、公開頁與後台

CopyC 2.0.1 起，App 出錯時會詢問使用者要不要回報；報告送到官網的 Worker，存在 Durable Object（`worker/reports.js`），
每一則寄一封 email 給開發者，開發者在後台決定哪些問題要公開在官網的問題列表。

| 網址 | 用途 | 誰看得到 |
| --- | --- | --- |
| `POST /api/report` | App 上傳報告 | App |
| `GET /api/issues`、`/issues/`、`/en/issues/` | 公開的問題列表（只有標題、平台、版本、次數、狀態） | 所有人 |
| `/admin/` | 後台：所有問題、報告、日誌、email；切換狀態 | 只有通過 Cloudflare Access 的開發者 |

問題的狀態：
- **未公開**（新問題預設）：只在後台。
- **✗ 已看到**：公開，表示正在處理。
- **✓ 已解決**：公開。

報告保留 90 天；問題列表（標題與次數）一直保留，可以在後台刪除。

---

## 需要在 Cloudflare 主控台做的設定

程式已經部署好，下面這些要用你的 Cloudflare 帳號操作。**沒做完之前**：報告照常收進來，但不會寄信；`/admin/` 會顯示「後台尚未設定」。

### 1. 開啟 Email Routing，加入收件信箱
1. Cloudflare 主控台 → 選網域 **dreamsworld.top** → 左邊 **Email → Email Routing**。
2. 第一次使用會請你**啟用**，並自動加上 MX、SPF 紀錄。
   - ⚠️ 如果 dreamsworld.top 已經用其他服務收信（例如 Google Workspace、Zoho），**先不要啟用**，告訴我改用別的做法。
3. **Destination addresses（目的地地址）→ Add destination address**：填你要收報告的私人 Gmail。
4. 到 Gmail 收信，點 Cloudflare 寄來的驗證連結。
5. 完成後告訴我：我會在 `wrangler.jsonc` 加上寄信的綁定（`send_email`）並推送。

### 2. 設定收件地址（保密變數）
1. 主控台 → **Workers 和 Pages → copyc → 設定 → 變數和祕密 → 新增**。
2. 類型選 **祕密（Secret）**，名稱 `REPORT_TO`，值填第 1 步驗證過的 Gmail → 部署。
   - 這個地址只存在 Cloudflare，不會出現在 GitHub。
3. 寄件地址預設是 `copyc-reports@dreamsworld.top`（不用另外建立）。如果 Email Routing 開在別的網域，另外新增純文字變數 `MAIL_FROM`，值填那個網域底下的地址。

### 3. 用 Cloudflare Access 保護後台
1. 主控台左邊 → **Zero Trust**。第一次使用會請你：
   - 取一個**團隊名稱**（例如 `dreamsworld`），之後的登入網址是 `https://<團隊名稱>.cloudflareaccess.com`。
   - 選 **Free 方案**（50 人以內免費）。可能要填付款方式，但 Free 方案不收費。
2. **Settings（設定）→ Authentication（驗證）**：確認 **One-time PIN（一次性驗證碼）** 已啟用（預設就有）。登入時會寄 6 位數驗證碼到你的信箱。
3. **Access → Applications（應用程式）→ Add an application → Self-hosted**：
   - Application name：`CopyC 後台`
   - Session duration：`24 hours`
   - Public hostname（公開主機名稱）：Subdomain 填 `www.copyc.app`，Domain 選 `dreamsworld.top`，Path 填 `admin`。
   - 再按 **Add public hostname** 加一組一樣的，但 Path 填 `admin/*`。
4. 下一步建立 **Policy（政策）**：
   - Policy name：`只有我`
   - Action：**Allow**
   - Include → Selector 選 **Emails**，值填你的 Gmail。
   - 儲存應用程式。
5. 打開剛建立的應用程式 → **Overview（概觀）**，複製 **Application Audience (AUD) Tag**。
6. 回到 **Workers 和 Pages → copyc → 設定 → 變數和祕密**，新增兩個**純文字**變數：
   - `ACCESS_TEAM`：第 1 步的團隊名稱（只填名稱，例如 `dreamsworld`，不要整個網址）
   - `ACCESS_AUD`：第 5 步複製的 AUD Tag
   - 部署。
7. 打開 `https://www.copyc.app.dreamsworld.top/admin/`：會先出現 Cloudflare 的登入頁，輸入你的 Gmail、收驗證碼，就會進到後台。

就算 Access 設錯，Worker 也會自己檢查 Access 的簽章；沒有通過的請求一律回 403，後台不會公開。

---

## App 上傳的格式（`POST /api/report`，JSON）

| 欄位 | 說明 |
| --- | --- |
| `v` | 固定 `1` |
| `platform` | `windows`／`macos`／`linux`／`android`／`ios` |
| `kind` | `crash`／`sync`／`transfer`／`ble`／`lan`／`update`／`other`／`manual`（使用者按「回報問題」） |
| `code` | 錯誤代碼，小寫英數與 `._-`，例如 `ble.connect.timeout`；同平台＋類型＋代碼合併成一個問題 |
| `device` | 16 位十六進位的裝置編號 |
| `version` | App 版本，例如 `2.0.1` |
| `os` | 系統版本（80 字內） |
| `message` | 錯誤訊息（500 字內） |
| `log` | 日誌（64 KB 內，不含剪貼簿內容、檔名、email） |
| `description` | 使用者填的簡述（1,000 字內，選填） |
| `email` | 只有使用者選「回報」時才有 |
| `lang` | App 語言 |

回應：`200 {"ok":true,"id":123}`；格式錯誤 `400 {"error":"..."}`；太頻繁 `429`。

限制：同一台裝置每小時 20 則、同一個 IP 每小時 60 則（只存 IP 的雜湊）。
寄信：每一則一封；一小時超過 30 封時，其餘在下一個整點合成一封摘要（報告都會存進後台）。
