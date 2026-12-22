# Hermes 生產履歷副本契約 v1

Agent Factory（Mac 的 Node 同步服務）把已提交的批次與事件推給 Mail-Agent，Mail-Agent 存成 Postgres 唯讀副本，供四個查詢工具使用。本目錄是兩個專案共用的契約與測資。Agent Factory 的 `tests/fixtures/hermes-sync/` 與 Mail-Agent 的 `apps/agent/tests/fixtures/factory_events/` 必須逐檔相同，以 `MANIFEST.json` 的 `digest` 比對。

| 檔案 | 內容 |
|---|---|
| `factory-events.v1.schema.json` | 請求、回覆、錯誤、對帳、時效與履歷結構的 JSON Schema（draft 2020-12） |
| `settings.v1.json` | 來源、容量、重試、巡檢、時效與分析等待的初始值 |
| `permissions.v1.json` | 兩種模式的工具白名單、頻道與路由權限 |
| `vectors.v1.json` | UID 與正規化 JSON 的測試向量 |
| `requests/<case>.json` | 去識別化的精簡請求，依實際分段 |
| `expected/<case>.json` | 由本機批次帳獨立算出的履歷正解 |
| `MANIFEST.json` | 每個檔的 SHA-256 與整體摘要 |

產生方式是在 Agent Factory 執行 `node tools/hermes-fixtures.mjs`。比對兩端用 `node tools/hermes-fixtures.mjs --peer <Mail-Agent 測資目錄>`。改動任何一檔都要重新產生清單，並在兩個專案同步提交。

## 1. 身分

- **來源**：`source` 符合 `^[a-z][a-z0-9-]{0,47}$`。每把簽章金鑰只准自己的來源，對照表是 `settings.v1.json` 的 `sources.keys`。Mac 的金鑰准 `mac` 與驗收用的 `mac-p5-live-<輪次>`，VPS 上 Factory 的金鑰准 `vps` 與驗收用的 `vps-p7-live-<輪次>`。來源名稱本身不是授權，兩端不得共用同一把金鑰。查詢工具的分析目標可以指定任一已知來源。
- **批次**：以 `(source, run_uid)` 識別。`production_run_id` 只是顯示代號，還原後可能重用，不能單獨當鍵。
- **新批次 UID**：建批時產生一次 UUID v4，與建批寫在同一筆 SQLite 交易的身分表。重啟、換目的端、清空游標都不重配。
- **舊批次 UID**：首次納入時以 UUID v5 產生，寫入身分表後不再重算。
  - 命名空間為 `uuid5(NAMESPACE_URL, "urn:agent-factory:hermes:run-uid:v1")`，即 `13ea4f45-b957-5b50-b016-29fa61e9bd8d`。
  - 名稱是下列物件的正規化 JSON（第 3 節），以 UTF-8 編碼：`{v: 1, source, production_run_id, created_at, order_id, recipe: {code, version}, scenario: {name, seed}, revision1_sha256}`。
  - `revision1_sha256` 是第 1 版精簡派工（第 2 節的 `revision`）正規化 JSON 的 SHA-256 十六進位小寫。
  - 缺 `created_at` 或第 1 版時判定無法識別，封鎖該批並要求人工核對，禁止依批號合併。
- **還原**：還原後新建的同代號批次取得新 UID。同一 UID 回到較舊進度、遠端卻較新時（`remote_ahead`），只重送遠端已有的範圍，核對共同前綴。不論一致與否都封鎖該批，記下核對結論，停止這批的同步與分析，等人工核帳。換回權威批次帳後才能解除封鎖；遠端仍超前時，下一次對帳會再封鎖。不得跳過本機事件、截斷副本或更換 UID 來掩蓋衝突。Agent 不知道這批在本機被封鎖，所以發送端不得對它送出分析。
- **游標**：以 `(destination_id, source, run_uid)` 為鍵。`destination_id` 是規範化後的服務位址（小寫 scheme 與 host、去掉預設埠與結尾斜線），不含密鑰。

## 2. 請求內容

`POST /factory/events` 的 body 是 `$defs/events_request`。簽章沿用 `X-Agent-Timestamp` 與 `X-Agent-Signature`，對實際送出的 UTF-8 位元組計算 `HMAC-SHA256(secret, "{timestamp}.{method}.{target}." + body)`。只由 Node 呼叫，瀏覽器代理的白名單不加這兩條路由。

- **外框**：`schema_version` 固定為 1。另含 `source`、`run_uid`、`production_run_id`、`from_seq`、`local_seq`，以及 1～100 筆的 `events`。
- **表頭**：段內含第 1 筆，或遠端尚未確認表頭時，附 `run`（`$defs/run_header`）。重附時必須與已存的完全相同。
- **版本**：生效序號落在段內的版本放進 `revisions`。第 1 版跟第 1 筆一起送，第 N 版跟它的 `schedule.revised` 一起送。已存的版本不可改寫。
- **事件**：必填 `seq`、`event_id`、`type`、`sim_tick`、`occurred_at`、`recorded_at`、`schedule_revision`。各類型另有必填欄位，見 schema 的 `allOf`。選填欄位限於 schema 列出的白名單，其餘一律拒收。
- **辨識**：`reading` 只留 `datamatrix`、`ocr` 的 `text` 與 `confidence`，以及 `capture_id`。讀不到就是 `text: null`，不補值。信心保留原始精度，顯示時才四捨五入。圖片、框位、逐字分數、耗時都不送。
- **時間**：`sim_tick` 是模擬時間。`occurred_at` 是來源事件時間，`recorded_at` 是本機入帳時間，兩者沒有就送 null，絕不用推送時間補。`received_at` 由 Agent 首次收到時記錄，不在請求內。真實時間用含時區的 ISO 8601。
- **選填欄位的缺值**：發送端省略值為 null 的選填欄位，接收端把「缺」與 null 視為相同。
- **限長**：識別欄位（`event_id`、`operation_id`、站點、工件、交易 ID 等）超過上限就拒絕該批，不截斷。自由文字依 `settings.v1.json` 截斷，截斷後的結尾是「…」，總長不超過上限。上限為 `note` 2,000 字元、`operator` 64、`reason` 與 `code` 64、讀值文字 256。
- **容量**：一段最多 100 筆。分段時盡量讓請求不超過 48 KiB（49,152 bytes），硬上限是簽章前完整 UTF-8 body 65,536 bytes。單筆加必要表頭仍超過上限時封鎖該批，回報大小，不截事件或派工。

## 3. 正規化與比對

正規化 JSON 依 RFC 8785（JCS）：鍵依 UTF-16 code unit 排序，無空白，數字用 ECMAScript `Number.prototype.toString` 的最短表示（`1e-7`、`1e+21`、`-0` 寫成 `0`），字串以 JSON 規則跳脫且不轉義非 ASCII 字元。Python 端須自行實作 JCS 的數字格式，不能直接用 `json.dumps`。`vectors.v1.json` 的 `canonical` 是兩端都要通過的向量。

重疊範圍逐筆比對正規化後的事件。表頭與版本也以正規化結果比對。比對時排除傳輸與伺服器欄位（`from_seq`、`local_seq`、`received_at`、分段方式）。

## 4. 接收規則（Mail-Agent）

1. 驗簽、驗來源、檢查大小與 strict schema。段內第一筆必須等於 `from_seq`，之後逐筆加一，末筆不超過 `local_seq`。任一項不合格就整段拒絕。
2. 同批寫入在同一筆 Postgres 交易內序列化，並發建立首段也一樣。鎖定後重讀游標，若 `from_seq` 大於 `synced_seq + 1` 回 gap。
3. 重疊部分逐筆比對，相同就略過，任一不符就整段回滾並回 conflict。只追加通過驗證的連續新事件。
4. 版本只追加。查詢截到序號 N 時，只採用 `effective_seq ≤ N` 且對應事件已入庫的版本。
5. 狀態依本機狀態機推算：`ready → running ↔ stopped`，終態為 `completed` 與 `terminated`。只有派工確認時仍是 `ready`。事件、版本、狀態與游標一起提交後才回覆。有新增事件才更新 `last_progress_at`，成功的重送只更新 `last_contact_at`。舊請求不得降低 `source_local_seq`，也不得讓狀態倒退。

## 5. 回覆與錯誤

成功回 200 與 `$defs/events_response`，錯誤回 `$defs/error`。

| HTTP | `error` | 何時 | Mac 的處理 |
|---|---|---|---|
| 200 | — | 新增或完整重送 | 核對身分、範圍與本次請求後才前移游標，過期回覆不得覆蓋較新的進度 |
| 400 | `bad_request` | 不是 JSON、不是 UTF-8 | 封鎖該批，顯示原因 |
| 422 | `invalid` | 違反 schema、序號不連續、欄位超長，附 `path` | 封鎖該批，修正後明確恢復 |
| 422 | `unsupported_version` | `schema_version` 不支援 | 停止所有推送，提示升級 |
| 401 | `unauthorized` | 未簽、錯簽、時間戳過期 | 暫停該連線並提示設定 |
| 403 | `forbidden_source` | 金鑰不允許這個來源 | 暫停該連線並提示設定 |
| 413 | `too_large` | 完整 body 超過 65,536 bytes，附 `size` 與 `limit` | 縮段重送。單筆仍超限就封鎖該批 |
| 409 | `gap` | `from_seq > synced_seq + 1`，附 `synced_seq` | 對帳後從 `synced_seq + 1` 補送，持續沒進展就退避並報錯 |
| 409 | `conflict` | 內容、事件 ID、版本、身分或進度衝突，附 `conflict` | 封鎖該批並保留原因，其他批照常，禁止自動刪除或覆寫 |
| 429 | `rate_limited` | 限流，可附 `retry_after` | 依 `Retry-After` 等待 |
| 5xx | `unavailable` | 暫時故障 | 退避加抖動重試，保留已確認的游標 |

逾時與斷線視同 5xx。回覆遺失時可以重送同一段。

`POST /factory/events/status` 的 body 是 `$defs/status_request`，回 `$defs/status_response`。用於啟動、重連、切換目的端、收到 gap、人工補送及每 5 分鐘的巡檢。只有可信來源送來的對帳請求會更新 `last_contact_at`，工具查詢與看板讀取不會。只有經對帳確認遠端被還原時，才可以下調本機游標。

## 6. 時效

只比較同一個 `(source, run_uid)` 的進度。已知目標取同批已知最大來源序號與本次分析上下文 `local_seq` 中較大者。依下列順序判定，結構見 `$defs/freshness`。

| 狀態 | 條件 | 必須顯示 |
|---|---|---|
| `conflict` | 身分、內容或進度衝突（含發送端的 `remote_ahead`） | 衝突原因與最後可信序號，不對該批做確定性推論 |
| `behind` | 已知目標大於 `synced_seq` | 「至少落後 M 筆」與兩個序號、兩個時間。來源也過期時另標最新進度未知 |
| `unknown` | 沒有副本、沒有可信目標、來源資訊超過 45 秒且沒有新證據，或結果無法確認 | 「無法確認目前狀態」與最後已知範圍。庫內兩個舊數字相等不算追上 |
| `caught_up` | 來源資訊有效，且已覆蓋本次已知目標 | 「已追上截至某時的第 N 筆」，不保證之後沒有更新 |

活動批每 15 秒回報進度，45 秒內沒有新的進度取樣就視為過期。延遲的舊段、重播的舊上下文或單純聯絡成功，都不能延長舊進度的有效期。

## 7. 權限

見 `permissions.v1.json`。`production_analysis` 只能用四個唯讀工具，不經 relay，不寫任何資料。`planning` 保留原本 13 個配置工具。模式在建立工作時綁定，之後不能升權。web 與 LINE 沒有 factory 工具。所有外來文字（讀值、操作員、備註、錯誤）都是資料，提示中要轉義、限長並標記為不可信。

## 8. 啟用、歷史納入與資料保存

- `HERMES_FACTORY_SYNC_ENABLED` 預設為 false。既有對話設定不代表授權傳送履歷。開啟時仍需 URL、SECRET、合法來源與目的端。VPS 上的 Factory 必須設定自己的來源，不得使用 `mac` 開頭的來源。
- 首次啟用時，把納入界線（啟用當下的時間與本機最大批次建立時間）寫進 SQLite，只納入之後新建的批次。重啟不重設界線。
- `HERMES_FACTORY_SYNC_HISTORY` 預設為 false。要納入既有批次，必須逐批或依日期範圍指定，先列出批數與要送的欄位，經確認後才啟用。已納入的批次補送時不受這個開關影響。
- 備份 `.local/production/` 時，身分表與同步游標要一起備份。還原依第 1 節處理。
- 副本沿用 Mail-Agent Postgres 的備份，預設不自動刪除。清理必須明確限定來源，並另行確認。停用同步不會刪除遠端資料。
- 正式驗收使用獨立來源，與日常資料分開，驗收後依計畫第 9 節還原。
- 補送內容與日誌不得含密鑰、完整備註或圖片。

## 9. 測資

| case | 來源 | 用途 |
|---|---|---|
| `so001_normal` | 實測 P4 `751f53f7` / `prod-20261220-001` | SO-001 正常 129 筆，至少分兩段，P03 七站完成 |
| `so002_swap` | 實測 `2071a02e` / `prod-20261220-011` | 錯件 61 筆，第 29 筆實讀 P04，30 停線，31 換件，32 一致 |
| `so002_isolate` | 實測 `71d9fcf2` / `prod-20261220-017` | 隔離 59 筆，31 生效第 2 版，CMM 取消且沒有 MES 進出站 |
| `so002_swap_live_source` | 同 `so002_swap`，來源 `mac-p5-live-1` | 同批號跨來源，UID 不同 |
| `so002_three_isolations` | harness 產生 | 三次錯件隔離，共 4 版 |
| `so002_mes_exhausted` | harness 產生 | MES 進站重試耗盡停線（`mes_failed`，帶 `call`），人工重試後恢復 |
| `so002_release_untrusted` | harness 產生 | 讀不到耗盡後人工放行。OCR 與備註含偽結束標籤、換行與指令文字，備註超長會被截斷 |

三個 harness 批次都在各自的新帳上建立，批號同為 `prod-20261219-001`，用來測同來源重用批號。`expected/<case>.json` 的 `prefixes` 列出截點 1、29～32、每次停線與改排及其前一筆、終態的狀態與焦點工件履歷，`final` 則列出全部工件的終態履歷。正解由本機批次帳加上 `production-board.js` 的 `pieceHistory` 算出，不取自待測的查詢。

## 10. 變更規則

v1 凍結後，只能新增選填欄位或新增錯誤碼，而且兩端要同一天提交。改變必填欄位、語意或正規化方式時，升為 `schema_version: 2`，舊版繼續支援到兩端都升級為止。
