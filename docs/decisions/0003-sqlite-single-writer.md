# 0003 批次帳只有一條 SQLite 寫入路徑

2026-12-23 採用，P8-4 與交易表索引 `be209f7`。

## 決定

批次快照、事件、MES 交易與核准只由 `ProductionLedger`（[services/production/store.js](../../services/production/store.js)）寫入 `production.sqlite`。批次的推進者依模式只有一個：

- 私有服務由 [server/runner.js](../../server/runner.js) 推進。分頁直接送事件或報工時，服務回 403 `server_driven`。
- 開發版由握有控制權的分頁推進，經 HTTP 寫入。
- 取像頁與 Pages 都不寫。

讀取和寫入分開：

- 接回只讀最新一批，用 `latestRunId()` 與 `GET /production/runs/latest`。
- 歷史清單由畫面另取，用 [src/run-history.js](../../src/run-history.js)。

外部 MES 呼叫不放進 SQLite 交易。資料表只做加法，例如 `create index if not exists`。

## 背景

批次帳從 P3 起就是生產事實的唯一來源。P7-3 把私有版的推進搬到伺服器。P8-4 之前，接回時要讀兩次整份歷史清單，runner 每次換狀態也讀一次清單。

## 原因

- 去重與排序集中在一處。同一個 `event_id` 只記一次，`seq` 依寫入順序連號。重播與重送都不會多一筆。
- 備份與還原可以驗證。還原時用原事件 ID 重送全部事件，新增必須是 0 筆。
- 讀寫分開後，接回不再隨歷史變慢。250 批時，接回從 3317 ms 降到 10.8 ms，讀取的批次從 501 批降到 1 批。
- 加了 `transactions(production_run_id)` 索引後，1000 批的歷史清單從 24.2 秒降到 0.79 秒。舊檔開啟時自動補建，舊版程式照樣讀寫。

## 代價

- 只有一個 Node 程序能寫這個檔。直連時查詢是同步的，會佔住事件迴圈。1000 批時，接回最久卡住 3.8 ms。
- 歷史清單仍逐批摺疊事件，每批約 0.79 ms，隨批數線性增長。剖析顯示約六成時間在 `foldRun` 重驗事件。
- 控制權與履歷同步也存在同一個檔，各自有寫入者。控制權表由 `services/production/control.js` 寫，同步表由 `services/production/sync-store.js` 寫。
- 備份前要先停服務，備份工具拿不到兩個庫的鎖就拒絕。
- 私有主機上的查詢成本還沒量過。

## 重評條件

| 觸發條件 | 先做的最小改動 | 驗收 |
|---|---|---|
| 歷史量或多寫入者確實造成延遲 | 先測 250 批與 1000 批的分頁、摘要與索引。仍達不到需求，才評估換資料庫 | 換庫要另訂雙讀比對、切換與還原演練 |

私有主機上的 1000 批清單超過 1 秒時，依序評估摘要表、分頁，以及 `status()` 未決計數用的 `state` 部分索引。
