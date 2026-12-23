# 目前工作狀態

- 初始化：DONE（2026-12-22）
- 工作模式：SERIAL（同一時間只有一個 AI 改檔案）
- 專案根目錄：GitHub `Evan717717/vocab-app`（公開）
- 資料 repo：`Evan717717/vocab-data`（Private）
- 正式規格：docs/SPEC.md
- 目前階段：T-009 已完成實作並開 PR 待審查（分支 `task/T-009`），交回 PM（Claude）審查
- 更新時間：2026-12-23T16:05+08:00
- 協調方式：改由 Claude Projects 的協調者（coordinator）帶多個討論串（threads）；開場簡報見 .ai/handoffs/H-003.md

## 寫入持有人

- 狀態：T-009 已由 Antigravity 完成並交回 PM（Claude）審查（分支 `task/T-009`）
- 最後寫入：Antigravity，完成 T-009 實作、自動測試、Chrome 瀏覽器實測與 H-014

## 當前焦點

- 目前任務：.ai/tasks/T-009.md（待 PM 審查 PR）
- 最新交接：.ai/handoffs/H-014.md（T-009）
- 待使用者：實機驗收 T-001 AC-04、T-002 AC-09、T-003 AC-20 與 AC-21、T-004 AC-10、T-005 AC-14、T-006 AC-12、T-007 AC-13、T-008 AC-16、T-009 AC-06（合併後）；確認 33 組重複（vocab-data/IMPORT-REPORT.md）
- 下一個具體動作：PM（Claude）審查 `task/T-009` 的 PR；通過並合併上線後，由 Evan 於 iPhone 實機驗收 AC-06

## 任務索引

| 任務 ID | 目的 | 狀態 | 持有人 | 任務檔 |
|---|---|---|---|---|
| T-001 | 今日複習卡片 + 記得／忘了 + 發音 + 讀取 vocab-data | 已合併上線，AC-04 待實機驗收 | PR #2 | .ai/tasks/T-001.md |
| T-002 | 修正 iPhone 版面切割與未連線狀態 | 已合併上線，AC-09 待實機驗收 | PR #4 | .ai/tasks/T-002.md |
| T-003 | 新增單字，並在複習卡片上編輯 | 已合併上線，AC-20、AC-21 待實機驗收 | PR #6 | .ai/tasks/T-003.md |
| T-004 | 自動填入單字欄位（不用 AI） | 已合併上線，AC-10 待實機驗收 | PR #8 | .ai/tasks/T-004.md |
| T-005 | 離開範例模式、例句點一下看翻譯 | 已合併上線，AC-14 待實機驗收 | PR #10 | .ai/tasks/T-005.md |
| T-006 | 改用自然的錄音發音 | 已合併上線，AC-12 待實機驗收 | PR #12 | .ai/tasks/T-006.md |
| T-007 | 畫面改成「盆栽」樣式 | 已合併上線，AC-13 待實機驗收 | PR #14 | .ai/tasks/T-007.md |
| T-008 | 搜尋、編輯今天沒出現的單字、重來 | 已合併上線，AC-16 待實機驗收 | PR #16 | .ai/tasks/T-008.md |
| T-009 | App 圖示換成「小苗」，並修正 T-008 留下的小問題 | 待審查（PR，AC-06 待實機驗收） | PM（Claude） | .ai/tasks/T-009.md |
