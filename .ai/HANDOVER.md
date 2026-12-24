# 換手規則：Antigravity ↔ Claude 互換實作

本檔只管「誰來寫程式」怎麼換。其他流程不變。**目前由誰實作，只看 `.ai/STATE.md` 的「目前實作方」。**

## 1. 固定不變的事

| 項目 | 做法 |
|---|---|
| PM／規格／審查 | Claude 的 PM 討論串。實作方換人，PM 不換 |
| 實作 | `Antigravity`（Gemini）或 `Claude`（另開的實作討論串），同一時間只有一個 |
| 實作與審查 | 不可是同一個討論串。審查照原本三級做，不以實作方的完成報告當證據 |
| 任務 | `.ai/tasks/T-xxx.md`；分支 `task/T-xxx`；交接 `.ai/handoffs/H-xxx.md`；PR 到 `main` |
| 上線 | 只有 Evan 同意後才合併。實作方不自行合併、不 force push |

**規劃分支**是 `claude/project-thread-bbk9v2`：任務檔、STATE、本檔的最新版都在這裡。`main` 和舊任務分支上的副本可能過期。在別的分支時這樣讀：

```bash
git fetch origin
git show origin/claude/project-thread-bbk9v2:.ai/STATE.md
git show origin/claude/project-thread-bbk9v2:.ai/HANDOVER.md
```

`.ai/STATE.md` 只由 PM 修改。實作方在任務分支只寫程式、測試、相關文件和自己的交接檔。

## 2. 實作方平常就要做到（額度隨時可能用完）

1. 開工第一件事：從規劃分支開 `task/T-xxx`，建立交接檔 `H-xxx.md`（編號接續最大號），先推上 GitHub。
2. 每完成一小段就 commit + push，最久不超過約 30 分鐘。還沒做完的提交訊息用 `wip:` 開頭。
3. 同一次提交更新交接檔的「進度」：做完哪幾點、還沒做哪幾點、哪些測試會失敗、下一步。
4. 全部做完、測試通過才開 PR（或把草稿改成正式）。交出前交接檔照 `TEMPLATE.md` 補齊。

沒推上 GitHub 的內容，接手者看不到，也不能假設存在。

### Claude 實作時（不需要 Evan 轉貼）

任務檔寫好後，PM 請協調者另開實作討論串。審查要修正時，PM 直接傳給該實作討論串。一次只實作一個任務；合併上線仍要 Evan 同意。

### 疊著做（上一個任務審查通過、Evan 還沒同意合併時）

下一個任務可以從上一個「審查通過」的任務分支開出，不必等合併。PR 的 base 先指向那個分支，並在說明寫合併順序。前一個合併後：把 base 改成 `main`，在任務分支 `git merge origin/main`（不 rebase、不 force push），`sw.js` 快取版本取較大者再加一，重跑測試。

## 3. 換手步驟

1. **停舊的**：原實作方推上最後進度並停止。已經沒額度、無法操作時，Evan 關掉或停止那個視窗即可，以 GitHub 上最後一次 push 為準。
2. **跟 PM 說**：「換成 Claude 實作」或「換回 Antigravity」。
3. **PM 更新 STATE**：改「目前實作方」、寫進行中的任務與分支最新 commit，推上去，然後給要貼的指令。
4. **接手**：新實作方照第 4 或第 5 節開工。

STATE 還沒改成自己之前，不寫任何檔案。

### 做到一半時接手

- 接同一條 `task/T-xxx`，不另開分支、不重做已完成的部分。
- 先看 `git log` 和跟 `origin/main` 的差異，再跑一次測試。交接檔和程式不一致時，以程式為準，並在交接檔寫下差異。
- 本機如果留有沒推上去的舊修改，不覆蓋、不丟棄、不推送，先回報 PM。

## 4. 貼給 Antigravity 的通用指令（開新視窗）

任何任務都用同一段，不用填空。

```text
請接手 GitHub repo Evan717717/vocab-app 的實作工作。
1. 在本機的 repo 執行 git fetch origin。有未提交或沒推上去的舊修改，先停下回報，不要覆蓋或丟棄。
2. 讀規劃分支上的最新文件：git show origin/claude/project-thread-bbk9v2:檔案路徑
   依序讀 AGENTS.md、.ai/HANDOVER.md、.ai/STATE.md，再讀 STATE 指定的任務檔與最新交接檔。
3. 只有 STATE 的「目前實作方」是 Antigravity 時才動手。不是、或沒有指定任務，就回報後停下。
4. 任務做到一半：切到 task/T-xxx 並 pull，接著做。還沒開始：git switch -c task/T-xxx origin/claude/project-thread-bbk9v2。
5. 照 HANDOVER.md 第 2 節邊做邊推，做完跑全部測試、開 PR 到 main。不要合併、不要 force push、不要改 .ai/STATE.md。
6. 開工前先用繁體中文告訴我：任務是什麼、做到哪、下一步、怎樣算完成。
```

修正審查問題時用**同一個視窗**；換新任務才**開新視窗**。

## 5. 給 Claude 實作討論串的任務說明

由 PM 或協調者開新討論串時使用，不需要 Evan 貼。

```text
你是 Evan717717/vocab-app 的實作方（不是 PM，不審查自己的成果，不合併）。
先讀規劃分支 claude/project-thread-bbk9v2 上的 AGENTS.md、.ai/HANDOVER.md、.ai/STATE.md、指定任務檔與最新交接檔。
STATE 的「目前實作方」是 Claude 且有指定任務時才動手。
在 task/T-xxx 上工作並推送（這是本任務允許推送的唯一分支），照 HANDOVER.md 第 2 節邊做邊推，完成後開 PR 到 main，回報 PM。
```
