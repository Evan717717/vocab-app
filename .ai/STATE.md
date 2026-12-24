# 目前工作狀態

- 初始化：DONE（2026-12-22）
- 工作模式：SERIAL（同一時間只有一個 AI 改檔案）
- 專案根目錄：GitHub `Evan717717/vocab-app`（公開）
- 資料 repo：`Evan717717/vocab-data`（Private）
- 正式規格：docs/SPEC.md
- 目前階段：T-015 第一輪審查不通過（PR #28 `51d0800`），待 Antigravity 修正 F1、F2
- 更新時間：2026-12-24T13:35+08:00
- 協調方式：改由 Claude Projects 的協調者（coordinator）帶多個討論串（threads）；開場簡報見 .ai/handoffs/H-003.md

## 寫入持有人

- 狀態：T-015 交給 Antigravity（Gemini），只寫 `task/T-015`
- 基準：`origin/claude/project-thread-bbk9v2` 最新版（程式同 main `f7fd689`）
- 最後寫入：PM（Claude），T-015 第一輪審查

## 當前焦點

- 目前任務：.ai/tasks/T-015.md
- 最新交接：.ai/handoffs/H-018.md（T-014 圈選回報與逐項合併）
- 待使用者：實機驗收 T-001 AC-04、T-002 AC-09、T-003 AC-20 與 AC-21、T-004 AC-10、T-005 AC-14、T-006 AC-12、T-007 AC-13、T-008 AC-16、T-009 AC-06、T-010 AC-15、T-011 AC-14、T-012 AC-21、T-013 AC-15、T-014 AC-20；確認 33 組重複（vocab-data/IMPORT-REPORT.md）
- 下一個具體動作：Antigravity 依 PR #28 審查留言修正，PM 複審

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
| T-009 | App 圖示換成「小苗」，並修正 T-008 留下的小問題 | 已合併上線，AC-06 待實機驗收 | PR #18 | .ai/tasks/T-009.md |
| T-010 | 例句點單字、查片語，直接存成單字卡 | 已合併上線，AC-15 待實機驗收 | PR #20 | .ai/tasks/T-010.md |
| T-011 | 拆句子與例句文法說明 | 已合併上線，AC-14 待實機驗收 | PR #20 | .ai/tasks/T-011.md |
| T-012 | 一次看一個意思，每一句例句各自能唸 | 已合併上線，AC-21 待實機驗收 | PR #22 | .ai/tasks/T-012.md |
| T-013 | 卡片背面記憶小圖，並修正連按「看下一個意思」 | 已合併上線，AC-15 待實機驗收 | PR #24 | .ai/tasks/T-013.md |
| T-014 | 在卡片上圈選問題並回報；修正內容與複習紀錄不互相蓋掉 | 已合併上線，AC-20 待實機驗收 | PR #26 | .ai/tasks/T-014.md |
| T-015 | 翻到背面先看例句，點了才顯示解釋 | CHANGES_REQUESTED | Antigravity | .ai/tasks/T-015.md |
