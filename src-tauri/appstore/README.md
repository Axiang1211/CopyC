# Mac App Store 版

和官網版（DMG）同一套程式，差別在建置選項 `--no-default-features --features appstore`：

| | 官網版 DMG | Mac App Store 版 |
| --- | --- | --- |
| 沙盒 | 無（Developer ID 簽章＋公證） | App Sandbox（`CopyC.entitlements`） |
| 更新 | 內建更新器（GitHub Release） | App Store；更新器不編進去 |
| 開機啟動 | LaunchAgent，安裝後預設開啟 | 系統「登入項目」（SMAppService），使用者自己打開 |
| Give me a Kopi | 連到官網贊助區 | 不顯示（App Store 只允許 App 內購贊助） |
| 收到的檔案 | 可以改資料夾 | 固定在「下載」 |
| 最低系統 | macOS 11 | macOS 13（登入項目 API） |

建置、簽章、打包成 `.pkg` 並上傳到 App Store Connect 都在 `.github/workflows/release.yml` 的 `macos-appstore` 工作；
需要的 GitHub Secrets 見那個工作開頭的說明。
