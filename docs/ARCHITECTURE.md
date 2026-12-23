# Agent Factory 架構手冊

這份手冊寫給接手維護的人。讀完之後，你應該知道新檔要放哪一層、哪些資料格式不能改，以及改完要跑哪些檢查。內容以 P8-6 交接的版本為準。

分層的唯一依據是 [tools/architecture.mjs](../tools/architecture.mjs)。手冊和那張表不一致時，以表為準，再回來改手冊。升版、還原與回退的步驟在 [ROLLBACK.md](ROLLBACK.md)，四個架構決定在 [decisions/](decisions/)。

## 三種模式在建置時決定

[src/run-mode.js](../src/run-mode.js) 匯出 `DEV` 與 `SERVICES` 兩個旗標。建置時就定下模式，用不到的程式不會打包進去。

| 模式 | 建置與啟動 | 網址 | 誰推進批次 | 後端 |
|---|---|---|---|---|
| Pages 公開回放 | `npm run build`，輸出 `dist/` | `/Agent-Factory/` 子路徑 | 沒有批次，只回放模擬 | 沒有後端，後端呼叫必須是 0 |
| Vite 開發 | `npm run dev` | `http://127.0.0.1:5173/` | 握有控制權的分頁 | Vite 外掛，資料在 `.local/production/` |
| 私有服務 | `npm run build:private`，再 `npm start` | 根路徑 `/` | [server/runner.js](../server/runner.js) | [server/index.js](../server/index.js)，資料在 `FACTORY_DATA` |

- **Pages 公開回放。** [deploy.yml](../.github/workflows/deploy.yml) 在每次推送 `main` 時測試並建置，但不發布。線上展示固定在 P6 版 `4ca09ab`。要更新展示時，手動執行這個 workflow，它的 `deploy` job 只在 `workflow_dispatch` 時跑。
- **Vite 開發。** [src/dev-server.js](../src/dev-server.js) 把 `/production`、`/hermes`、`/vision` 三組路由掛進 Vite，[src/evidence-server.js](../src/evidence-server.js) 另外掛 `/evidence/*` 匯出。只有這個模式有 `window.agentFactory`、測試注入與匯出鈕。要連 Hermes 時，把 `HERMES_FACTORY_URL` 與 `HERMES_FACTORY_SECRET` 寫進 `.env.local`，格式見 `.env.example`。
- **私有服務。** 只裝正式依賴就能啟動，不載入 Vite。伺服器拒絕測試注入、開發匯出與 Hermes 佇列寫入。分頁只跟隨畫面並下指令。分頁直接送事件或報工時，服務回 403 `server_driven`。設定項目見 [server/config.js](../server/config.js)，部署檔案在 [deploy/](../deploy/)。

要在本機開著私有服務操作，執行 `node tools/p7-private-rehearsal.mjs --chrome "$CHROME" --out <空資料夾> --serve 8090`。這支工具用 [tools/private-stage.mjs](../tools/private-stage.mjs) 起真的 `server/index.js`、無頭取像瀏覽器與假 Hermes，資料只寫在 `--out`。`CHROME` 的取得方式見「瀏覽器與映像驗收工具」一節。

## 兩個瀏覽器入口共用一個場景

`index.html` 只載入 [src/main.js](../src/main.js)。`main.js` 在掛載介面、讀取瀏覽器儲存、取得控制權之前就分流：

- 有服務，而且網址帶 `?capture`：動態載入 [src/capture-page.js](../src/capture-page.js)。`main.js` 先同步掛上 `window.factoryCapture`，它的 `ready`、`open(view)` 與 `shoot(request)` 都轉給動態載入的取像頁。
- 其他情況：動態載入 [src/app.js](../src/app.js)，也就是操作頁與 A～E 五頁控制台。

兩個入口都用 [src/scene/](../src/scene/) 建 3D 場景。取像頁只在私有服務與開發版存在，Pages 建置裡沒有取像頁的分塊。

[server/capture.js](../server/capture.js) 經 CDP 在取像瀏覽器開 `/?capture`。它在 `Page.loadEventFired` 之後等 `ready`，換批時呼叫 `open(view)`，每道工序呼叫 `shoot`。取像頁不掛控制台、Hermes、控制權與業務輪詢，不讀寫草稿，不跑主畫面迴圈，也不呼叫任何 API。

Vite 另有三個 HTML 入口：`studio.html`、`factory-agent-proposal.html`，以及只做轉址的 `app.html`。入口清單在 [vite.config.js](../vite.config.js) 的 `rollupOptions.input`。

## 模組地圖

每個原始檔恰好屬於一層。下表的「可匯入的層」不含自己這層，同層之間一律可以匯入。

| 層 | 責任 | 環境 | 可匯入的層 | 可用套件 | 代表檔 |
|---|---|---|---|---|---|
| contracts | 只有 JSDoc 型別的共用結構，沒有執行時程式 | pure | 無 | 無 | `src/contracts/production.js`、`src/contracts/capture.js` |
| domain | 業務規則與純計算，不碰 DOM、Three.js、HTTP、SQLite 或 Vite | pure | contracts | 無 | `src/production-run.js`、`src/domain/event-ids.js`、`src/sim.js`、`src/plan-approval.js`、`src/plan-state.js` |
| application | 核准、推進、重試與外部服務的介面。時鐘、讀值、查詢與命令由呼叫端注入，伺服器也用 | shared | contracts、domain | 無 | `src/application/plan-apply.js`、`src/production-driver.js`、`src/production-client.js`、`src/changeover.js`、`src/run-history.js` |
| client | 只在分頁裡跑的流程：控制權與跟隨端 | browser | contracts、domain、application | 無 | `src/control.js`、`src/remote-production.js` |
| scene | 共用 3D 場景：模型、貼圖、相機、渲染與釋放。只收場景資料 | browser | contracts、domain | `three`、`zxing-wasm` | `src/scene/factory-scene.js`、`src/scene/capture.js`、`src/scene/view-camera.js`、`src/scene/resource-cache.js`、`src/vision-capture.js` |
| ui | 操作介面：DOM、互動與瀏覽器儲存，經應用層下指令 | browser | contracts、domain、application、scene | `three` | `src/console/`、`src/studio/`、`src/stop-panel.js`、`src/production-board.js` |
| entry | 瀏覽器入口，各自組裝依賴 | browser | contracts、domain、application、client、scene、ui | `three` | `src/main.js`、`src/app.js`、`src/capture-page.js`、`src/run-mode.js` |
| server | 私有服務與外部服務：HTTP、SQLite、MES、Vision、Hermes。不依賴畫面與場景 | node | contracts、domain、application | `node:` 內建模組、`zxing-wasm` | `server/`、`services/production/store.js`、`services/vision/service.js`、`services/mes/adapter.js`、`src/production-server.js` |
| tooling | 建置設定、Vite 開發外掛、測試、驗收工具與離線資料產生 | Node 加瀏覽器全域 | 全部 | 全部 | `tools/`、`tests/`、`vite.config.js`、`src/dev-server.js`、`services/datagen/` |
| legacy | 舊 2D 基準測試 | CommonJS | 全部 | 全部 | `test-demo.cjs` |

各環境的限制由 [eslint.config.js](../eslint.config.js) 依分層表產生：

- pure 只能用瀏覽器與 Node 共有的語言設施。它不能用 `fetch`、`WebSocket`、`BroadcastChannel`、`localStorage`、`sessionStorage`、`navigator`，也不能用 `globalThis`。
- shared 另外可以用 `fetch`。它不能用瀏覽器儲存與 `navigator`，也不能經 `globalThis` 拿 `document`、`window`、`process`、`Buffer` 這類只在單一環境才有的物件。
- 瀏覽器層可以匯入的資產只有 css、png、jpg、webp、svg、glb、gltf、wasm 與 woff 字型。`.ts`、`.json` 與沒有副檔名的檔都會被擋。
- tooling 與 legacy 以外，`import()` 只能用字面字串，否則分層檢查看不到目標。
- 行內的 ESLint 設定一律無效。要例外時，寫在 `eslint.config.js`。

P8-6 交接時，`npm run check:boundaries` 報告 203 個原始檔：contracts 2、domain 27、application 8、client 2、scene 12、ui 27、entry 4、server 29、tooling 91、legacy 1。靜態循環是 0 個。要看每個檔屬於哪一層，執行 `npm run check:boundaries -- --list`。

## 每種資料只有一個寫入者

模組邊界依「誰寫這份資料」來劃。改程式前，先找到那份資料的寫入者。需要寫入時，經過它的介面，不要在別處開第二條寫入路徑。

| 資料 | 存放位置 | 唯一寫入者 | 其他人怎麼用 |
|---|---|---|---|
| 批次帳：批次快照、事件、MES 交易、核准、工單、批次 UID | `production.sqlite` 的 `runs`、`events`、`transactions`、`approvals`、`work_orders`、`run_identity` | `ProductionLedger`（[services/production/store.js](../services/production/store.js)） | 瀏覽器經 `/production/*` 路由，伺服器經 `ledgerClient` 直連 |
| 控制權租約 | `production.sqlite` 的 `control_leases` | `ControlLease`（[services/production/control.js](../services/production/control.js)） | 分頁經 [src/control.js](../src/control.js) 取得、續租與接手 |
| 履歷同步的游標與納入範圍 | `production.sqlite` 的 `hermes_scope`、`hermes_include`、`hermes_sync`、`hermes_lease` | [services/production/sync-store.js](../services/production/sync-store.js)，它另外會替舊批次補 `run_identity` | 只在 `HERMES_FACTORY_SYNC_ENABLED` 開啟時運作 |
| Mock MES 實績 | `mes.sqlite` | `MockMes`（[services/mes/mock-mes.js](../services/mes/mock-mes.js)） | 只經批次帳的 `callMes` 呼叫 |
| 辨識截圖與讀值 | `captures/<批次>/<辨識事件 ID>` 的 `.raw.png`、`.png` 與 `.json` | Vision 服務（[services/vision/store.js](../services/vision/store.js)） | `GET /vision/captures/{批次}/{截圖 ID}` 取回 |
| 版本清單 | 資料卷的 `versions.json` | [server/versions.js](../server/versions.js) | 服務每次啟動時，版本與上一筆不同才追加 |
| 草稿與正式布局 | 瀏覽器 `localStorage` 的 `agentFactory.plan.v1` | `app.js` 經 [src/plan-state.js](../src/plan-state.js) | 取像頁呼叫 `restorePlan(null)`，不讀也不寫 |

唯一的例外是 `run_identity`。新批次的 UID 由批次帳在建批時寫入。`sync-store.js` 只在指定納入舊批次時，替它補一筆來源標成 `legacy` 的 UID。

批次的推進也只有一個來源，依模式而定：

- 私有服務由 `server/runner.js` 推進。分頁全部關掉時，批次照樣做完。
- 開發版由握有控制權的分頁推進。驅動端是同一支 [src/production-driver.js](../src/production-driver.js)，經 HTTP 寫入批次帳。
- 取像頁只讀伺服器送來的批次快照，不推進，也不報工。
- Pages 只回放，沒有批次帳。

外部服務各有一個替換點，都不依賴畫面：

- MES 經 [services/mes/adapter.js](../services/mes/adapter.js)。`MES_ADAPTER=mock` 是預設值。`MES_ADAPTER=http` 讀 `mes.config.json`。私有服務只接受 `mock`。
- Vision 經 [services/vision/service.js](../services/vision/service.js) 的 `createVisionService`。
- Hermes 經 [src/hermes-server.js](../src/hermes-server.js)，把 `/hermes/*` 簽章後轉往 Mail-Agent 的 `/factory/*`。
- 驅動端要的生產服務是 `LedgerApi` 介面。HTTP 實作是 `productionClient`，伺服器直連的實作是 `ledgerClient`，兩者都在 [src/production-client.js](../src/production-client.js)。

## 資料契約

### 型別定義在 `src/contracts/`

[src/contracts/production.js](../src/contracts/production.js) 與 [src/contracts/capture.js](../src/contracts/capture.js) 只有 JSDoc 型別和一行 `export {}`。型別不取代執行時檢查。外部送進來的 JSON 仍由 `plan-approval.js` 的 `verifyPlan`、`production-run.js` 的 `check` 與 `store.js` 驗證。

`production.js` 定義批次帳的形狀。事件與交易的欄位用 snake_case，批次快照用 camelCase。

| 型別 | 用途 |
|---|---|
| `Operation` | 一道工序：哪一件在哪台機台做配方第幾道，起訖 tick |
| `Revision` | 一版排程。第 1 版從頭生效，之後每版由一筆 `schedule.revised` 發布 |
| `Scenario` | 批次的讀值注入情境 |
| `RunSettings` | 辨識重試次數、判定門檻與 MES 逾時重試設定 |
| `WorkOrder` | 外部工單，`source`、`externalId`、`version` 三者認一份工單 |
| `Approval` | 方案核准。同一個 `id` 重送只會得到同一批 |
| `Run` | 批次快照。建批後只有 `revisions` 會因改排而增加 |
| `BatchInput` | 建批請求，沒有 `id`、`date` 與 `createdAt` |
| `EventType` | 入帳事件的 11 種類型 |
| `ProductionEvent` | 一筆入帳事件，`event_id` 用來去重，`seq` 由批次帳連號 |
| `EventDraft` | 驅動端送出、還沒有 `seq` 的事件 |
| `Transaction` | MES 交易，狀態是 `pending`、`running` 或 `confirmed` |
| `RunStatus` | 批次狀態：`ready`、`running`、`stopped`、`completed`、`terminated` |
| `OperationProgress` | 一道工序摺疊後的進度 |
| `BatchState` | 事件摺疊後的批次狀態，由 `foldRun` 產生 |
| `BatchView` | 一批的完整檢視，等於 `GET /production/runs/{id}` 的內容 |
| `Rejection` | 生產服務的拒絕，帶 `code` |
| `Reply` | 生產服務的回覆，成功與拒絕寫成同一個物件 |
| `Ledger` | 批次帳給伺服器直連用的最小介面 |
| `LedgerApi` | 驅動端需要的生產服務，HTTP 與直連都要實作 |

`capture.js` 定義截圖與讀值。同一張 PNG 在三段的形狀不同，不能混用：瀏覽器場景拍的是 `Blob`，取像頁經 CDP 回伺服器的是 base64 字串，伺服器端是 `Buffer`。

| 型別 | 用途 |
|---|---|
| `Field` | 一欄讀值。讀不到時 `text` 是 `null`、`confidence` 是 0 |
| `Reading` | 一次讀值，有微碼與序號兩欄，`recognition.js` 依它判定 |
| `Base64Png` | 品牌型別。只有 `capture-page.js` 編碼的地方能產生 |
| `ShotTiming` | 截圖各段的毫秒數 |
| `BlobShot`、`WireShot`、`BufferShot` | 三段各自的截圖形狀 |
| `CaptureRequest` | 伺服器請取像頁拍一張的請求 |
| `CapturePage` | `window.factoryCapture` 的介面 |
| `Capturer` | 伺服器端的取像程序，由 `createCapture` 產生 |
| `VisionService` | Vision 服務的介面 |
| `ReadRequest` | 伺服器端送 Vision 辨識的請求，PNG 是 `Buffer` |
| `ReaderRequest` | 驅動端一次讀值的請求 |

契約在這些地方接上實作：`ledgerClient` 標 `@returns {LedgerApi}`，`productionClient` 用 `@satisfies`，`ProductionLedger` 用 `@implements {Ledger}`，驅動端送出的事件對 `EventDraft` 檢查，Vision 路由的參數標 `VisionService`。

### 這些格式必須保持相容

下表各項必須保持相容。要改其中一項時，先寫遷移計畫，並保留舊路徑。

| 項目 | 目前的規則 | 由誰守住 |
|---|---|---|
| 網址 | Pages 在 `/Agent-Factory/`。私有服務在 `/`，取像頁在 `/?capture`。`/app.html` 轉址到首頁。API 前綴是 `/production/*`、`/vision/*`、`/hermes/*`，健康檢查是 `/health/live` 與 `/health/ready` | [vite.config.js](../vite.config.js)、[server/index.js](../server/index.js)、`tests/factory-server.test.js` |
| 五頁 | A 產線總覽 `#command`、B 產線規劃與排程比較 `#mission`、C 工程藍圖 `#blueprint`、D 視覺品管 `#vision`、E 現場看板 `#wall`。切頁只切面板的可見性，3D 畫布不重建 | [src/console/navigation.js](../src/console/navigation.js)、`tools/p7-pages-check.mjs --part pages` |
| 草稿存檔與舊布局遷移 | `restorePlan` 讀 `agentFactory.plan.v1`。沒有或壞掉時，舊的 `agentFactory.module-layout.v2` 加 `agentFactory.wire-layout.v1` 變成 SO-001 的正式布局，之後不再寫舊鍵 | [src/plan-state.js](../src/plan-state.js)、`tests/plan-state.test.js` |
| 沒有路由版號的舊批 | P7-1 以前的批次沒有 `routingVersion` 與核准內容。`routingOf(run)` 對這些批次回 `shipped-v0` | [src/production-run.js](../src/production-run.js)、`tests/p7-planning.test.js` |
| 事件排序與 ID | 批次帳依寫入順序給 `seq`，從 1 起連號。辨識 ID 是 `<批次>:<工序>:recognition:<第幾次>`，進出站是 `<批次>:<工序>:track_in` 與 `track_out`，派工是 `<批次>:schedule:<版號>` | [src/domain/event-ids.js](../src/domain/event-ids.js)、`tests/p8-event-ids.test.js` 的 9 組固定 ID |
| SQLite 格式 | `production.sqlite` 與 `mes.sqlite` 兩個檔，資料表見上一節。只允許 `create ... if not exists` 這類加法。`transactions_by_run` 索引在 `be209f7` 加入，舊版程式照樣讀寫 | `services/production/store.js` 的 `SCHEMA`、`tests/backup.test.js`、`tests/p8-ledger-queries.test.js` |
| 截圖位置 | `<資料卷>/captures/<批次>/<辨識事件 ID>.raw.png`、`.png`、`.json`。舊 capture ID 要能取回原圖 | [services/vision/store.js](../services/vision/store.js)、`tests/vision.test.js` |
| P5 履歷同步欄位 | 投影與請求格式 `SCHEMA_VERSION = 1`，契約在 `tests/fixtures/hermes-sync/` | [src/hermes-projection.js](../src/hermes-projection.js)、`tests/hermes-projection.test.js`、`tests/hermes-sync.test.js` |
| P6 視覺基準 | `services/datagen/freeze.json` 記門檻（微碼 0.8、序號 0.7）與 36 個檔的雜湊，成績在 [VISION_REPORT.md](VISION_REPORT.md) | [services/datagen/freeze.mjs](../services/datagen/freeze.mjs)、`npm run check:boundaries`、`tests/p6-score.test.js` |

P6 凍結檔不能改，連註解與空白都不行。凍結檔是 `freeze.json` 列的程式、字型、樣板與 zxing，例如 `src/recognition.js`、`src/workpiece-marking.js` 與 `services/vision/` 的解碼程式。改了之後，P6 驗收的 `plan.mjs accept` 與 `run.mjs` 會拒跑。`npm run check:boundaries` 用 P6 驗收同一個比對逐檔核對雜湊，多一張或少一張樣板也算不符，所以凍結檔也不能列進 `TYPED`，因為加 `// @ts-check` 就改了位元組。ESLint 對凍結檔不套 `no-useless-assignment`。真的要改凍結檔，要照 P6 計畫重新凍結並換新種子。

## 檢查與測試

### npm 指令

| 指令 | 實際執行 | 檢查什麼 |
|---|---|---|
| `npm run lint` | `eslint . --max-warnings 0` | 每個檔的匯入與全域變數是否符合分層表 |
| `npm run typecheck` | `tsc -p tsconfig.json` | 開頭有 `// @ts-check` 的檔。寬鬆模式，`strict` 與 `checkJs` 都關 |
| `npm run check:boundaries` | `node tools/check-boundaries.mjs` | 整個專案的性質：分層完整、靜態循環、受檢檔、測試探索、Vite 入口、映像的兩段 COPY、正式依賴、`public/` 白名單、workflow 觸發路徑與檢查步驟 |
| `npm test` | `node --test tests/*.test.js && node test-demo.cjs` | 全部單元測試與舊 2D 測試。`tests/p8-architecture.test.js` 的 55 個架構反例也在裡面 |
| `npm run build` | `vite build` | Pages 用的 `dist/` |
| `npm run build:private` | `vite build --mode private` | 私有服務用的 `dist-private/` |

P8-6 交接時，`npm test` 有 509 項。只有 `tests/hermes-projection.test.js` 的 T01 可以略過，條件是沒有 `.local/evidence/`。不要新增未說明的略過或待辦。兩種建置都會警告有超過 500 kB 的 JS 分塊，這是既有現象。

### CI

| Workflow | 何時觸發 | Node | 步驟 |
|---|---|---|---|
| [deploy.yml](../.github/workflows/deploy.yml) | 每次推送 `main`，或手動執行 | 22 | `npm ci`、`lint`、`typecheck`、`check:boundaries`、`npm test`、`npm run build`。只有手動執行時才發布 Pages |
| [images.yml](../.github/workflows/images.yml) | 推送任何分支時改到 `paths:` 列的路徑，或手動執行 | 24 | `test` job 跑同樣四項檢查。`smoke` job 建兩個映像，跑 `tools/p7-image-smoke.mjs` |

`check:boundaries` 會核對兩個 workflow 都有 `- run: npm run lint`、`typecheck`、`check:boundaries`、`npm test` 四行，而且這些步驟沒有 `if:` 或 `continue-on-error`。

### 依改動選測試組

每個小提交先跑對應的組。例如 `node --test tests/production-run.test.js tests/vision.test.js`。每個階段結束時，再跑全套與兩種建置。

| 組 | 改到這些地方時 | 測試檔（`tests/<名稱>.test.js`） |
|---|---|---|
| A 事件與重送 | 事件 ID、批次帳寫入、MES、備份 | `p8-event-ids`、`production-run`、`production-server`、`vision`、`mes-contract`、`stop-handling`、`production-board`、`backup`、`hermes-projection` |
| B 核准與控制 | 草稿、套用、換線、控制權、runner | `plan-state`、`p7-planning`、`changeover`、`control`、`server-runner`、`p7-gaps`、`p8-plan-apply` |
| C 畫面與取像 | 場景、標記、取像、看板、控制台 | `workpiece-marking`、`vision-capture`、`vision-overlay`、`p7-pages`、`capture`、`reschedule`、`production-board`、`console`、`p8-resource-cache`、`p8-scene-data`、`p8-scene-capture` |
| D 介面與資料 | 驅動端、HTTP 用戶端、查詢、同步 | `production-driver`、`server-runner`、`factory-server`、`mes-contract`、`production-server`、`hermes-sync`、`backup`、`p8-production-client`、`p8-ledger-queries` |

### 瀏覽器與映像驗收工具

瀏覽器工具都要 chrome-headless-shell `154.0.8037.57`，和 [deploy/capture.Dockerfile](../deploy/capture.Dockerfile) 同版。安裝方式與映像相同：

```sh
npx @puppeteer/browsers@2 install chrome-headless-shell@154.0.8037.57 --path ~/.cache/puppeteer
CHROME=~/.cache/puppeteer/chrome-headless-shell/mac_arm-154.0.8037.57/chrome-headless-shell-mac-arm64/chrome-headless-shell
```

`CHROME` 是 Apple 晶片 Mac 的路徑，其他平台的資料夾名稱不同。

在乾淨的候選副本根目錄執行這些工具，不要在平常的工作區執行。乾淨副本可以這樣建立：

```sh
git worktree add --detach "$CAND" <commit>
cd "$CAND" && npm ci
```

工作區有 `.env.local` 與 `.local/`，`p8-modes.mjs` 遇到就拒跑。其他工具不會自己拒跑，但它們讀工具所在副本的程式與 `dist-private/`，在工作區跑出來的結果代表工作區，不代表候選版。每支工具的 `--out` 要指向空的或還沒建立的資料夾。這些工具共用固定的除錯埠，一次只跑一支。

| 工具 | 何時跑 | 前置條件 | 通過的樣子 |
|---|---|---|---|
| `node tools/p7-baseline.mjs` | 改排程、布局、資源或配方之後 | 無 | 固定三案和 `tests/fixtures/p7/baseline.json` 一致。不要用 `--write` 消除差異 |
| `node tools/architecture-probes.mjs` | 改排程、規劃選項、工序 ID、工件標記或 MES 回覆處理之後 | 無 | 只列觀察值，不判定通過。和上一版的輸出逐項對照 |
| `node tools/p8-modes.mjs --chrome "$CHROME" --out "$OUT/modes"` | 改入口、建置設定、資產或三模式任一模式的行為之後 | 乾淨副本。沒有 `.env*`、`.local/`、`.local-comfy/`、`mes.config.json`、`deploy/factory.env`、`deploy/backups/`。`node_modules` 在副本內並符合 lockfile。9381、9382、5291 埠沒被占用。副本不是 git 工作樹時加 `--sha <commit>` | 48/48，exit 0。工具會在 `--out` 重做兩種建置 |
| `node tools/p7-pages-check.mjs --part gates` 與 `--part pages` | 改控制台、五頁、停線或延遲相關程式之後 | 先 `npm run build:private`。gates 用 9340、9341 埠，pages 用 9350、9351 埠。量延遲時不要同時跑別的工作 | gates 10/10，pages 29/29 |
| `node tools/p8-capture-check.mjs --chrome "$CHROME" --out "$OUT/capture" --runs 5` | 改取像頁、入口分流或 `server/capture.js` 之後 | 先 `npm run build:private`。至少 5 輪。9333、9334 埠 | 8/8。取像頁的業務 API、控制租約與儲存寫入都是 0 |
| `node tools/p7-private-rehearsal.mjs --chrome "$CHROME" --out "$OUT/runs" --batches 3 --faults` | 改場景、取像、runner、批次帳或備份之後 | 先 `npm run build:private`。9333 埠 | 每批辨識一致、有效進站、有效出站各 42 筆，交易 85 筆。故障批先停 `capture_lost` 再停 `service_restart`。還原重送新增 0 筆。辨識截圖和上一個候選版逐位元相同 |
| `node tools/p7-private-rehearsal.mjs --chrome "$CHROME" --out "$OUT/soak" --batches 15` | 改快取、場景資源或取像頁之後的長跑 | 同上。只和同一台機器、同一個繪圖後端、同一版工具的結果比 | 第 13～15 批結束時 Chromium RSS 中位數不超過第 4～6 批的 115% |
| `node tools/p8-ledger-bench.mjs --out "$OUT/bench"` | 改批次帳查詢或資料表之後 | 不需要瀏覽器。預設量 1、50、100、250 批，要量 1000 批時加 `--sizes 1,50,100,250,1000` | 沒有固定門檻。新舊版在同一台機器交錯量，再比較 |
| `node tools/p7-image-smoke.mjs --version <commit> --out <空資料夾>` | 改到映像內容、Compose 或部署路徑之後 | Linux x86_64 與 Docker。先用同一個 commit 建好 `agent-factory:<commit>` 與 `agent-factory-capture:<commit>`。只在獨立測試環境跑，平常由 `images.yml` 執行 | 23 項全過。工具用 `agent-factory-smoke` 專案，跑完刪掉自己的卷 |

`p8-modes` 與 `p7-pages-check` 的控制台瀏覽器預設用 Metal 繪圖，沒有 Metal 的平台加 `--gl swiftshader`。`p8-capture-check` 與 `p7-private-rehearsal` 預設用 SwiftShader，和取像映像相同。不要拿 Metal 的數字和 SwiftShader 的數字直接比較。

### 一次完整重跑

在乾淨副本依序執行：

```sh
npm ci
node tools/p7-baseline.mjs
node tools/architecture-probes.mjs
npm run lint
npm run typecheck
npm run check:boundaries
npm test
npm run build
npm run build:private
node tools/p8-modes.mjs --chrome "$CHROME" --out "$OUT/modes"
node tools/p7-pages-check.mjs --part gates --chrome "$CHROME" --out "$OUT/gates"
node tools/p7-pages-check.mjs --part pages --chrome "$CHROME" --out "$OUT/pages"
node tools/p8-capture-check.mjs --chrome "$CHROME" --out "$OUT/capture" --runs 5
node tools/p7-private-rehearsal.mjs --chrome "$CHROME" --out "$OUT/runs" --batches 3 --faults
node tools/p7-private-rehearsal.mjs --chrome "$CHROME" --out "$OUT/soak" --batches 15
```

`OUT` 是這一輪專用的絕對路徑。映像試跑另由 `images.yml` 在 Linux CI 執行。

## 新增一個原始檔

1. 決定新檔屬於哪一層。如果它落在分層表已有的資料夾裡，例如 `src/scene/`、`src/domain/`、`server/`、`tests/` 或 `tools/`，就不用改表。否則把確切路徑加進 [tools/architecture.mjs](../tools/architecture.mjs) 那一層的 `paths`。一個檔只能列在一層。
2. 處理型別檢查。新檔放在 `src/contracts/`、`src/domain/`、`src/application/` 或 `src/scene/` 時，第一行寫 `// @ts-check`。其他位置的檔要納入檢查時，把路徑加進同一個檔的 `TYPED`，P6 凍結檔除外。契約檔只能有 JSDoc 與一行 `export {}`。
3. 新檔在新的頂層資料夾時，把資料夾加進 [tsconfig.json](../tsconfig.json) 的 `include`。沒加的話，`tsc` 不會檢查它。
4. 把測試放在 `tests/` 第一層，檔名是 `<名稱>.test.js`。不要用子資料夾，也不要用 `.spec.js`。測試共用的輔助檔可以放在 `tests/`，檔名不要以 `.test.js` 結尾。
5. 檢查映像白名單。[deploy/factory.Dockerfile](../deploy/factory.Dockerfile) 的建置階段只複製根目錄的四個 HTML、`vite.config.js`、`public/`、`src/`、`services/` 與一張報告圖，執行階段只複製 `server/`、`src/`、`services/`。瀏覽器建置或 `server/index.js` 用到的新檔在這些位置以外時，在 [.dockerignore](../.dockerignore) 加一行 `!<路徑>`，並在對應的階段加 `COPY`。`docs/visuals/vision-report-failures.png` 就是這樣加進建置階段的。`services/datagen/` 被 `.dockerignore` 排除，不進映像。
6. 私有服務用到新套件時，把它列在 `package.json` 的 `dependencies`。映像只裝正式依賴。
7. 新增根目錄的 HTML 時，把它加進 `vite.config.js` 的 `rollupOptions.input`，並同時處理第 5 步。
8. 檢查 workflow 觸發路徑。新路徑沒有被 [images.yml](../.github/workflows/images.yml) 的 `paths:` 涵蓋時，加一行。`deploy.yml` 沒有路徑篩選，不用改。
9. 執行 `npm run lint`、`npm run typecheck`、`npm run check:boundaries` 與 `npm test`。四項都要通過。

要放寬某一層能匯入的層或套件時，改分層表該層的 `may` 或 `packages`，並在 `tests/p8-architecture.test.js` 加一個反例，證明規則仍擋得住不該放行的匯入。
