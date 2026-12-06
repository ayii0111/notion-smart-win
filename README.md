# notion-smart-win

讓 Claude Code 讀 Notion 頁面時更省 context 的 mod（function hooks plugin）。

官方 Notion MCP 的 `notion-fetch` 只能整頁讀取，回傳內容會全部進 context；頁面太大時還會超過 MCP 輸出上限，只能被存成檔案。這個 mod 會攔截讀取，在 mod 內部（不進 context）處理頁面，只把整理過的結果交給 agent。

## 前提

- Claude Code 已連上官方 Notion MCP（claude.ai Notion connector）
- 支援 function hooks（mods）的 Claude Code 版本

## Windows 版

與 macOS 版的差異：家目錄改由 `HOME` 或 `USERPROFILE` 取得；清除快取改用 `$.fs` 逐一刪除（Windows 沒有 `rm`）；辨識 Windows 路徑（`C:\…`）的 MCP 輸出存檔。比對頁面差異仍使用 `git`（Claude Code 在 Windows 本來就需要 Git for Windows）。

## 安裝／移除（Windows）

需求：Windows 10 x64 以上、[Claude Code](https://docs.claude.com/en/docs/claude-code)。

一鍵安裝：

```powershell
irm https://raw.githubusercontent.com/ayii0111/notion-smart-win/main/install.ps1 | iex
```

或先下載、檢視內容後再執行：

```powershell
irm https://raw.githubusercontent.com/ayii0111/notion-smart-win/main/install.ps1 -OutFile install.ps1
# 使用者自行檢視內容
.\install.ps1
```

也可以在 Claude Code 中直接安裝：`/plugin install notion-smart --marketplace ayii0111/notion-smart-win`

安裝後重開 Claude Code，或在其中執行 `/reload-plugins`。重新執行安裝指令即可更新。

移除：

```powershell
irm https://raw.githubusercontent.com/ayii0111/notion-smart-win/main/uninstall.ps1 | iex
```

不要和 macOS 版（`notion-smart@custom-tools`）同時安裝。

## 功能

| 名稱 | 類型 | 機制 | 使用時機 |
|---|---|---|---|
| `notion_read` | 工具 | 短頁（≤ 6,000 字元）回傳原文；長頁回傳分層大綱與摘要 | 讀任何頁面 |
| `notion_grep` | 工具 | 從本機快取做頁內搜尋，列出全部匹配行與行號 | 找特定字詞、指令 |
| `notion_diff` | 工具 | 重新抓頁面，與基準版本逐行比較，只回傳差異 | 確認用戶是否手動修改 |
| `/notion-raw` | 指令 | 切換原文模式（不攔截、不摘要） | 摘要不可靠，想看原始內容 |
| `/notion-cache` | 指令 | 顯示快取狀態；`/notion-cache clear` 清空 | 查看或重置快取 |

原生 `notion-fetch` 也會被自動接手，效果等同 `notion_read`。

### notion_read 參數

```
{ page }                          短頁原文；長頁大綱 + 摘要
{ page, purpose: "找安裝方式" }    摘要針對閱讀目的
{ page, section: "15" }           讀指定段落；太大時先列出子段落
{ page, section: "15.3.1" }       分層編號
{ page, section: "15", full: true } 整段讀出，不再分層
{ page, full: true }              全文（長頁第一次會被擋下，請先試 grep / section）
{ page, ..., code: true }         不折疊程式碼（非必要不要用）
```

### 長頁摘要格式

```
[notion-smart] 「標題」（ID），共 N 字元、K 段，最後編輯 …
## 段落大綱      程式產生；大段落自動往下一層展開；標註程式碼量
## 摘要          ≤ 1,500 字元，重點標來源段落 [§n]
## 關鍵資料      數字、指令、網址逐字照錄
## 未涵蓋        摘要略過的段落
```

摘要由 `haiku` 產生，並依頁面 hash 快取，頁面沒變就不重新摘要。

### 程式碼保護

- 單一程式碼區塊超過 800 字元，折疊成一行標記
- 一次讀取中，程式碼累計超過 1,200 字元，之後的區塊一律折疊
- 大綱標註：`〔多為程式碼 N 字元，非必要不載入〕`、`〔含程式碼 N 字元〕`
- 需要完整程式碼時才加 `code: true`

### 用戶修改偵測

- 每次讀取都會更新「基準版本」＝ agent 最後看到的內容
- agent 用 `notion-update-page` 寫入前，先檢查用戶有沒有改過；寫入後更新基準，避免把 agent 自己的修改誤判成用戶修改
- 比較前會去掉每次都會變的雜訊（時間戳、簽名網址、留言標記）

### 退路

- 連續失敗 3 次：熔斷，本 session 退回原生 Notion MCP
- 用戶說「不對、有誤、錯了」等字眼（且 30 分鐘內回傳過摘要）：提示 agent 回頭核對原文，並放行一次全文
- `/notion-raw`：手動切換原文模式

## 快取

| 位置 | 內容 |
|---|---|
| `~/.claude/notion-cache/pages/<頁面ID>/` | `current.md`（基準）、`previous.md`、`summary.md`、`user-change.diff` |
| mod 的 `$.store` | 索引（標題、字元數、hash、時間） |

- 原文快取只在**同一輪對話**內有效：同一輪裡連續 `notion_read {section}`／`notion_grep` 共用快取；用戶送出下一則訊息時全部失效，下次讀取一律重抓，確保讀到用戶在兩輪之間的修改（另有 10 分鐘上限）
- 重抓在 mod 內部進行，原文不進 context；摘要依 hash 快取，頁面沒變不重新摘要
- 原生 `notion-fetch`、`notion_diff` 一律重抓；`/notion-raw` 原文模式下不使用快取
- 每次 session 開始時清除 30 天未使用的頁面，最多保留 300 頁（LRU）

## 調整門檻

都在 `hooks/register.ts` 開頭：

| 常數 | 預設 | 說明 |
|---|---|---|
| `SHORT_LIMIT` | 6000 | 短頁門檻，以下直接回傳原文 |
| `SUMMARY_LIMIT` | 1500 | 摘要字元上限 |
| `SUMMARY_MODEL` | `haiku` | 摘要模型 |
| `SPLIT_LIMIT` | 6000 | 段落超過此值就往下一層切 |
| `CODE_INLINE_LIMIT` | 800 | 單一程式碼區塊折疊門檻 |
| `CODE_BUDGET` | 1200 | 每次讀取的程式碼累計額度 |
| `FRESH_MS` | 10 分鐘 | 快取新鮮度 |

## 開發

```bash
claude --plugin-dir ~/projects/cc-tools/custom-tools/notion-smart       # 載入本機版本啟動
claude plugin validate .                                    # 驗證
npx -p typescript tsc -p .                                  # 型別檢查（型別由引擎寫入 .claude-plugin/types/）
```

修改後要推上 GitHub，再重跑 `./install.sh`，已安裝的版本才會更新。

## 已知限制

- 依賴 Notion MCP 的回傳格式（JSON 的 `title`、`text`、`page_last_edited_at`、`metadata.type`）；Notion 改格式時要跟著改
- 只處理頁面；資料庫、data source 直接放行
- 寫入 Notion（`notion-update-page`）在 auto mode 下預設需要授權
