# 環境、執行、驗證與復原

本檔由實際操作專案的 AI 填寫；不臆測命令。尚未實測的指令須標示「未驗證」。

## 基本環境

- 作業系統與架構：Linux（開發／CI 環境）；瀏覽器端為 iOS Safari / Android Chrome / 桌面現代瀏覽器
- 語言／執行環境：純前端 HTML + CSS + 原生 ES Modules（無建置步驟、無 npm 依賴）；自動測試使用 Node.js 22+ 內建 `node:test`
- 安裝檔、依賴清單：無（零外部套件）
- 外部服務：GitHub Contents API / Git Blob API（僅存取 `Evan717717/vocab-data` 的 `words.json`）
- 敏感資料規則：GitHub fine-grained token 僅由使用者在 App 畫面輸入並存於瀏覽器 `localStorage`（key: `vocab_app_v1_token`），絕不寫進程式碼或 commit

## 操作方式

| 操作 | 工作目錄與實際命令／GUI 步驟 | 預期結果 | 實測日期與版本 |
|---|---|---|---|
| 安裝依賴 | 不需要（零依賴） | 直接可執行 | 2026-12-22（`task/T-001`） |
| 本機預覽啟動 | 專案根目錄執行 `python3 -m http.server 8765 --bind 127.0.0.1`，瀏覽器開 `http://127.0.0.1:8765` | 顯示首次設定畫面，可點範例模式試用 | 2026-12-22（`task/T-001`） |
| 正常停止 | `Ctrl+C` 結束 `http.server` | 程序停止 | 2026-12-22（`task/T-001`） |
| 驗收／自動測試 | 專案根目錄執行 `node --test tests/scheduler.test.mjs` | 8/8 測試通過（含 AC-01～AC-03） | 2026-12-22（`task/T-001`，Node v22.23.5） |
| 安全檢查（AC-06） | `rg -n "(ghp_\|github_pat_\|gho_\|ghs_\|AIza\|sk-\|BEGIN PRIVATE KEY)" .` | 僅允許 `index.html` 的 placeholder 文字，無真實權杖 | 2026-12-22（`task/T-001`） |
| 建置或打包 | 不需要（GitHub Pages 直接服務根目錄靜態檔） | — | 2026-12-22（`task/T-001`） |

## 測試與背景程序

- 安全的假資料：`samples/words.sample.json`（3 筆：`subsidy`、`foible`、`affection`）
- 測試寫入範圍：`node --test tests/scheduler.test.mjs` 為純記憶體測試，不寫入檔案或網路
- 已知限制：真實 GitHub 同步（AC-04）與手機主畫面全螢幕（AC-05）需在個人裝置輸入權杖並於 HTTPS 環境實測

## 資料與版本回復

- 被 Git 追蹤的範圍：本 repo（`Evan717717/vocab-app`）僅追蹤應用程式碼、樣本與 `.ai/` 文件
- 單字資料位置：獨立 Private repo `Evan717717/vocab-data` 的 `words.json`，每次同步皆為一筆 Git commit，可直接以 Git 歷史回溯
- 不受 Git 保護的本機資料：瀏覽器 `localStorage` 內的權杖、快取、設定與尚未同步的 `pending` 佇列

## 交付與發布

- 正式發布方式：合併至 `main` 後由 GitHub Pages 靜態部署（尚未合併與上線）
