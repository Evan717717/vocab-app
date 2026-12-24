# 專案共識與規格入口

狀態：ACCEPTED 方向（2026-12-22，Evan 確認：搬離 Notion、資料放 GitHub、網頁 App、vocab-app 公開）

正式規格：[docs/SPEC.md](../docs/SPEC.md)。本檔只放摘要，衝突時以 SPEC 為準。

## 摘要

- 專案：單字記憶曲線 App（取代 Notion「VCB」單字庫）
- 使用者：Evan 一個人，手機為主、電腦為輔
- 第一版成果：匯入 Notion 單字、今日複習卡片、記得／忘了、發音、搜尋、快速新增、積壓處理
- 不做（第一版）：AI 說明、AI 自動補欄位、統計
- 程式：本 repo（公開），網頁 App（PWA），GitHub Pages 上線
- 資料：Private repo `Evan717717/vocab-data` 的 `words.json`；App 用只能讀寫該 repo 的權杖存取
- 驗收：SPEC「驗收例子」A1～A6

## 安全規則（本 repo 公開，務必遵守）

- 任何權杖、金鑰、密碼都不能寫進程式或 commit。權杖只由使用者在 App 設定畫面輸入，存在該裝置本機。
- 不把 `words.json` 或任何真實單字資料放進本 repo。測試用的範例資料只放幾筆，放在 `samples/`。
- 程式只能存取 `vocab-data`，不能要求更大範圍的 GitHub 權限。

## 分工

- 業主：Evan（確認規格、方向決策、最後驗收）
- PM／架構／審查：Claude 雲端工作階段（Opus）
- 實作：Antigravity（Gemini，由 Evan 貼上指令接任務）或 Claude 的實作討論串，兩者可隨時互換（D-007、`.ai/HANDOVER.md`）；只推到 `task/T-xxx` 分支，不直接改 main
- 品管：Claude 子代理（Sonnet）
- 流程依據：`Evan717717/Personal-AI` 的 docs/automation-design.md
