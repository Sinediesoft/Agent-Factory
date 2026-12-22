# Agent Factory — 產線排程與 3D 模擬平台

[![Deploy](https://github.com/Sinediesoft/Agent-Factory/actions/workflows/deploy.yml/badge.svg)](https://github.com/Sinediesoft/Agent-Factory/actions/workflows/deploy.yml)

> 八台機台、兩支共軌機械手臂、六件手機外殼模具工件的事件排程與 3D 回放。
> 在瀏覽器裡拖放機台、手臂和軌道重新配置產線，排程會依新布局重算。

**線上展示：<https://sinediesoft.github.io/Agent-Factory/>**（靜態合成示範與回放，不含後端服務）

## 3D 控制台與架構評估

首頁預設開啟 **A 數位中控**。五頁在同一個分頁內切換，共用一個 3D 場景。切頁保留目前的回放時間、草稿和停線表單。正式批次執行中請保持分頁開啟，重新載入會觸發原有的停線保護。

| 頁面 | 操作 |
|---|---|
| A 數位中控 `#command` | 全局檢視、機內外監視、模組編輯與回放。點機台列進機內。往下看訂單、庫存、手臂定位圖、故障、事件與甘特圖。 |
| B 排程工坊 `#mission` | 選規劃訂單、機台與空位，比較草稿、移機、調入庫存或增購。點方案切換甘特圖，點色條看工序起訖。下方保留 Hermes、工單配方、方案表、換線紀錄及場地庫存。 |
| C 工程藍圖 `#blueprint` | 依實際配置繪製平面圖，點工序或機台查座標和預排加工占比，從「編輯布局」回 A。 |
| D 視覺品管 `#vision` | 依所選批次查看辨識截圖與框位、工件履歷、異常及 MES。未選批次時先顯示 [P6 離線驗收](docs/VISION_REPORT.md)。 |
| E 現場看板 `#wall` | 大字顯示目前場景的進度、工件、機台狀態及交期，點機台可追到下一道作業和機內畫面。 |

**從比較到套用**　B 的本機試算沿用 `compare_options`。按「送至方案表」會替換最近的比較結果。按「選用」後才寫入草稿，有增購時需先確認模擬庫存變更。回 A 檢視布局，選「儲存套用」或「捨棄」。有生產服務時沿用原流程建立批次並發布 MES 派工，靜態版只更新本機模擬。歷史批次選單只切換看板履歷與甘特圖，3D 仍顯示目前場景。

- **控制權**　同時只有一個分頁能寫入，其他分頁唯讀，按「接手控制」才換手。私有服務由伺服器推進批次，分頁全關也會做完。本機開發版由握有控制權的分頁推進，接手或重新載入會停線一次。
- **備份**　私有服務停止後執行 `node server/backup.js backup --data <資料卷> --to <備份資料夾>`，再用 `verify`、`restore` 核對與還原到新資料夾。
- 頁尾「五款原型」保留獨立的 [studio.html](http://127.0.0.1:5173/studio.html)。`node tools/studio-export.mjs` 產生的 `.local/studio/Agent-Factory.html` 是原型預覽，使用獨立合成資料，與 3D 控制台的草稿和批次分開。
- [架構評估與導入順序](docs/ARCHITECTURE_REVIEW.md) 和 [VPS 與廠內部署圖](docs/factory-deployment.html) 說明現況、目標與驗收條件。執行 `node tools/architecture-probes.mjs` 可重跑工單基準、跨批身分與模擬 MES 回執案例。

![Agent Factory 3D 產線：機台、雙臂與共用軌道](docs/visuals/agent-factory-blender-preview.png)

## 它能做什麼

| 功能 | 一句話說明 |
|---|---|
| 事件排程 | 六件工件依序走完七道工序；手臂出發前先預約軌段、轉盤與停靠位，加工與搬運可以同時進行 |
| 3D 回放 | Three.js 場景依同一個模擬時鐘重現滑門、狀態燈、手臂關節與夾爪，可暫停、調倍率、對照甘特圖 |
| 產線配置編輯器 | 15 種模組（7 種機台、手臂、5 種軌道、交接台、換爪架）可拖放、吸附、旋轉，確認後重算排程 |
| 監視畫面 | 全景、機外、機內三種視角；機內可看加工頭與量測測頭的動作 |

## 關鍵數字（固定示範情境）

| 項目 | 結果 |
|---|---|
| 工序完成 | **42 筆**（6 件 × 7 道），6 件全部入庫 |
| 最後一件入庫 | **第 257.44 分鐘**（加工與品檢工作量共 300 機台分鐘，靠平行作業壓縮） |
| 軌道路網 | 36 個模組、6 座轉盤、16 個停靠端點 |
| 時間精度 | 0.1 模擬秒 |
| 自動測試 | `npm test` 執行 Node 測試與舊版 2D 原型驗證 |

⚠️ 機台幾何、工時與工件都是合成示範資料（`synthetic_demo`），3D 模型是概念外觀，不是原廠 CAD。

## 架構

```mermaid
flowchart LR
  editor[產線配置編輯器<br/>拖放機台・手臂・軌道] --> net[軌道路網<br/>模組・接面・停靠位]
  cfg[合成設定與版本化配方] --> sim
  net --> sim[事件排程核心<br/>移動・動作・資源預約]
  sim -->|事件序列| clock[回放時鐘]
  clock --> scene[Three.js 3D 場景]
  clock --> panel[甘特圖・產線面板・監視畫面]
  sim --> ledger[執行帳本<br/>冪等・占用保留]
```

規格與驗收條件見 [企劃書 v1.74](factory-agent-proposal.html)，原始 v1.8 企劃書保留於 [docs/archive/](docs/archive/factory-agent-proposal-v1.8.html)。

## 設計取捨

- **移動前先預約整條路徑**：手臂出發前一次排入完整路徑（軌段、轉盤、停靠位），不在未定義的段界等待，避免兩臂在共用軌道上互卡。
- **派工規則明確、結果可重現**：同一個任務依「最早能開始取放 → 較少換爪 → R1」選手臂，相同輸入永遠得到相同排程。
- **LLM 不碰控制命令**：模型輸出只能對應到版本化配方，再經後端欄位檢查；工藝與控制命令不交給 LLM 生成。
- **執行帳本先做到冪等**：同一個 ID 重送不會重複建立；狀態未知時保留資源占用，為日後接實機留下安全邊界。
- **3D 只是排程的投影**：所有動畫都由同一個模擬時鐘驅動，畫面、甘特圖與事件紀錄不會對不上。

## 技術棧

| 類別 | 使用 |
|---|---|
| 前端與 3D | JavaScript（ES modules）、Three.js、Vite |
| 3D 素材 | Blender（`bpy` 腳本建模）、ComfyUI（機台外殼生成）、Onshape |
| 規劃與查詢（選用） | Mail-Agent 的 Hermes factory 模組 |
| 模擬批次與視覺 | Node.js、SQLite、MockMes、ZXing WASM 與字型樣板 |
| 測試與部署 | Node.js test runner、GitHub Actions → GitHub Pages |

## 我的角色

個人專案。我負責產品規格（設備、工序路由、派工規則與驗收條件，見企劃書 v1.74）、排程規則的取捨與驗收；實作過程與 AI coding agent（Codex）協作，交接紀錄見 [CODEX_HANDOFF.md](CODEX_HANDOFF.md)。

## 發展方向（規劃中，尚未實作）

- **讀 CAD 圖檔規劃製程**：OpenCASCADE 解析 STP／STL 幾何 → Jev（TypeSafe 雲端決策模型）做第一關分流與把關 → 旗艦雲端 LLM 做深度製程規劃。
- **真實工單與製程匯入**：目前可試排三份版本化配方。下一步是依產品版次、材料和設備能力核對現場工單。
- **監控儀表板接上實際機台資料**：目前監視畫面是模擬回放，沒有接實體攝影機或機台。

## 啟動

建議使用支援 `node:sqlite` 的 Node.js 24 以上版本與 npm。此專案在 Node.js 26.11.1 驗證。

```sh
npm install
npm run dev
```

開啟 `http://127.0.0.1:5173/` 查看 3D 模擬。舊網址 `/app.html` 會導向首頁；v1.74 企劃書與舊 2D 原型位於 `/factory-agent-proposal.html`。

要連 Hermes 時，在 Mail-Agent 執行 `infra/vps/fetch-factory-secret.sh`，把 `HERMES_FACTORY_URL` 與 `HERMES_FACTORY_SECRET` 寫進 `.env.local`（格式見 `.env.example`）。dev server 把 `/hermes/*` 簽章後轉到 Mail-Agent 的 `/factory/*`，沒設定時回 503。build 不讀這兩個值。

B「排程工坊」的 Hermes 面板經這條路對話。Hermes 呼叫 `get_layout` 時，面板讀目前的草稿布局送回去。GitHub Pages 的靜態版沒有這條路，面板顯示停用。

```sh
npm test       # 新模擬核心與舊 2D 原型
npm run build  # 產生 GitHub Pages 子路徑可用的 dist/
```

`npm run preview` 可檢查靜態建置成果，網址為 `http://127.0.0.1:4173/Agent-Factory/`。

## 在 3D 場景配置機台、手臂與軌道

在 A 按「編輯」，機台清單會切換為「模組型錄」，提供 15 種模組。選卡片可以移動場內既有設備，在「配置對象」選「＋ 新增」可建立同型設備。軌道卡片預設新增，也可從清單選取既有軌段。

| 分類 | 模組與快捷鍵 |
| --- | --- |
| FANUC 機台 | **W** 線切割機、**C** CNC 粗加工、**F** CNC 特徵加工、**J** CNC 精加工、**G** 平面研磨機、**E** 放電加工機、**M** 三次元量測機 |
| FANUC 手臂 | **H** 共軌搬運手臂 |
| 共軌組件 | **1** 直軌、**2** 90° 彎軌、**3** 區內環軌、**4** 分歧轉盤、**5** 停靠支軌 |
| 設備 | **X** 交接台、**K** 換爪架 |

1. 將卡片拖入場景，或按快捷鍵後點地板。半透明模型表示正在預覽，方向鍵可微調。按 **R** 轉 90°，按 **Shift + R** 反轉，也可直接點角度。
2. 機台進料面會吸附到空閒停靠位，鄰機底座可側面貼齊。手臂滑座需要對準空閒停靠位。延伸軌道時，將軌端靠近開放接面，或用「接面 → 定位」精確放置。停靠位 A 與 B 分別支援機台 0° 與 270°。
3. 按 **Enter** 或「確定部署」會保存草稿並重算試排。**Esc** 取消定位預覽。確認草稿後按「儲存套用」才會更新正式布局。布局存在目前瀏覽器，會沿用舊版 WIRE 的位置與工單選擇。
4. 按「開始回放」跑原本的六件工單。「試播上下料」可看已接軌機台的取放動作。「試播手臂」會跟隨該手臂的實際搬運任務。機台與料倉之間需要雙向可達，手臂也要能到達換爪位。若缺少某道工序，控制台會指出待接軌的設備。

例如，可在放電區環軌的空接面接上直軌、彎軌和停靠支軌，再將 CNC 特徵加工機吸附至新支軌。確認後，手臂會沿新增軌段上下料。想先練習單台機器的轉向與部署，可看線割機移到 B 位的操作錄影。[觀看 WIRE-01 操作示範](public/wire-layout-demo.webm)

## GitHub Pages

公開倉庫後，在 Settings → Pages 將 Build and deployment → Source 設為 GitHub Actions。推送至 `main` 會由 `.github/workflows/deploy.yml` 執行測試、建置並發布 `dist/`。公開網址為 <https://sinediesoft.github.io/Agent-Factory/>。GitHub Pages 只提供 3D 合成示範與回放，不執行本機 LLM API。

CNC 工作區的四台機台共用以 FANUC ROBODRILL α-D21MiB5 Plus 為外觀參考的 Onshape 模型，包含單扇滑門、斜紋視窗與右側操作面板。在場景上方選擇 CNC 編號後按「上下料試播」，可觀看該台首件工件從正門上料、加工到完工下料。四台共用進區軌道，並各有對準門口的專用停靠支線。[觀看 CNC-R01、R02、L02 完整試播](docs/visuals/cnc-area-front-cycles.mp4)

WIRE-01 使用本機 ComfyUI 生成的 ROBOCUT 風格外殼與可升降的黃色槽門。在場景上方選「WIRE-01」後點「上下料試播」，即可觀看正面進料、關門線割與完工下料。[完整試播](docs/visuals/wire-01-full-cycle.mp4)

EDM-01 使用本機 ComfyUI 生成的雙柱式成形放電機外殼。在場景上方選「EDM-01」後點「上下料試播」，可觀看手臂從正門上下料，以及槽門關閉後銅電極下降、放電、退回的完整循環。[26 秒試播](docs/visuals/edm-01-full-cycle.mp4)

GRIND-01 的外殼由本機 ComfyUI 生成，採 FANUC 控制器風格、黃色單滑門和水平主軸砂輪。選「GRIND-01」並按「上下料試播」，可觀看手臂將工件放上磁力工作台、關門研磨，以及完工後用保護夾爪取件。[26 秒試播](docs/visuals/grind-01-full-cycle.mp4)

CMM-01 是位於 CNC 區、最終精加工後的橋式三次元品檢機台。ComfyUI 先重建固定外殼並驗證中央進料空間，Blender 再組裝量測台、安全門與可動測頭。選「CMM-01」並按「上下料試播」，可觀看工件經正門上料、3 分鐘合成尺寸品檢、完工取件與成品入庫。[機台近景](docs/visuals/cmm-01-preview.png)

兩台 FANUC 風格機械手臂共用本機 ComfyUI 生成的三段可動外殼。在場景上方選「R1 機械手臂」或「R2 機械手臂」，按「手臂試播」，可跟著同一台手臂沿軌道換爪、從正門上料，再回到機台取出完工件。R1 示範平面研磨，R2 示範線割。[40 秒雙臂試播](docs/visuals/r1-r2-full-cycle.mp4)

## 出廠示範布局與 SO-001

- 固定七道順序：`L01/R01 → GRIND → WIRE → R02 → EDM → L02 → CMM → FG`，六件逐件流轉；粗加工 4+8 分鐘，每件加工 47 分鐘，再加 3 分鐘示範品檢。
- 兩臂按同一任務「最早開始取放動作 → 較少換爪 → R1」選擇，接單後用目前預約表重新排入路徑。加工與手臂工作可非同步重疊。
- 工具共有兩把 ROUGH、兩把 PROTECT，具唯一 ID 和固定槽位；研磨完成後下料使用 PROTECT。首次裝爪不卸舊爪。
- 六組支軌整條互斥、主環順向分段預約、區內環預約、轉盤與停靠位計時；移動前一次排入完整路徑，不在未定義的段界等待。
- RAW / WIP / FG 有限槽位。目的地滿載時保留源站工件；WIP 在下游忙碌時暫存，FG 滿載會阻擋完成。
- Blender 製作的八設備、雙臂與完整九環軌道已接入 Three.js 場景。3D 軌道包含雙鋼軌、枕木、六座轉盤、16 個停靠端點（含線割備用 B 位）；轉盤、設備滑門、三色機台狀態燈、關節與兩種夾爪受事件回放控制。綠燈為運行中、橘燈為工序完成待收料、紅燈為異常；固定正常示範不會亮紅燈。上方切換「全景」、「機外監視」、「機內監視」；各工作區透過機外監視的工作區選單切換。模型顯示比例滑動條可在 70%–200% 間調整，預設 110% 並記住選擇，不改變排程座標與時間。甘特圖、事件追溯、播放、暫停、倍率與時間軸沿用。暫停後必須手動繼續。
- 產線面板依模擬時間顯示工單進度與機台占用；同一筆工單的機台方塊與 3D 標籤共用顏色。故障碼有獨立區塊，依 `machine_faulted` 事件顯示機台與 `code`，在 `machine_recovered` 後移除。固定示範排程沒有故障事件，因此預設顯示「目前沒有故障碼」。
- 監視系統提供 CNC／品檢、研磨、線割、放電、料倉及雙臂 / 換爪區切換，使用同一 3D 回放充當模擬監視畫面。「機內全景」隔離選定機台，移開外殼，放大加工頭或量測測頭與夾具；工序期間依模擬時鐘顯示可動零件、接觸點效果與進度。「工序動畫演示」會跳到所選機台的示範區段，播完該工件的連續工序後暫停。「機外工作區」依設備位置從工作區正面上方 45° 自動框住整區，顯示該區機台的狀態燈；全景與機外監視都可點擊機台 3D 物件直達機內監視，標籤只顯示機台與訂單資訊。料倉及換爪區使用機外視角。監視畫面大小可在 65%–100% 間調整並記住選擇，目前沒有接入實體攝影機。
- 模擬執行帳本 `src/execution-ledger.js` 分開接受、執行、未知、完成與失敗；重送同 ID 不重複建立，未知或未確認清空時保留占用。

## 合成示範參數

集中設定於 [src/config.js](src/config.js)。主環六個接點、8 個半徑 2 m 的區內環、六組支軌、16 個停靠接入段（含 B 位），軌道參考高度 0.2 m、軌距 0.58 m、枕木間距約 0.9 m，速度 0.5 m/s，轉盤半徑 1.1 m，最小時間刻度 0.1 秒。預設路網由既有軌道定義切成 36 個模組。編輯後的鋼軌外形、定位圖與路徑預約共用模組的中心線和接點。CNC 開門 / 關門各 3 秒、伸入 / 退出各 4 秒、夾爪夾緊 / 張開各 2 秒、治具夾緊 / 鬆開各 2 秒、對位 2 秒、放件 / 抽件各 3 秒。其他設備、庫存與換爪時間亦列在設定檔，沒有套用 CNC 動作鏈。

Blender 可編輯場景與 GLB 見 [docs/BLENDER_MODELS.md](docs/BLENDER_MODELS.md)。本次沒有可用的 Blender MCP，因此以 Blender `bpy` 產出；模型是示範概念，並非原廠 CAD。

預設六件工件均完成七道工序，共 42 筆工序完成、6 筆成品入庫確認。RAW / WIP / FG 從 `6/0/0` 變為 `0/0/6`。加工與品檢工作量為 300 機台分鐘，最後一件成品在第 257.44 分鐘入庫，兩臂在第 259.09 分鐘均已回到各自的停車位。手臂將工件放入 WIP 後會先離開共用停靠位，避免另一臂進站時與等待中的手臂相撞。

## 明確尚未完成

- 已確認布局的復原與重做。
- 校正過的幾何、完整 3D 掃掠碰撞、轉轍機構與服務區四工具槽的實際可達性驗證。現有軌道模型是合成示範，資源互斥驗證不代表物理機構可建造。
- 執行時手動補料 / 移走成品、故障注入後的動態重排與完整異常復原 UI。執行帳本目前是獨立核心契約，尚未連接實機 Adapter。
- Agent Factory 本體的私有部署，現場 FANUC / 其他設備型號、G-code、OT 安全互鎖、真實 MES/ERP 與實機接線。Hermes 既有整合驗收見 [開發企劃](docs/HERMES_FACTORY_PLAN.md)。

## 檔案

| 路徑 | 用途 |
| --- | --- |
| `index.html`, `src/app.js`, `src/style.css` | 3D MVP 首頁與畫面；`app.html` 保留舊網址導向 |
| `src/config.js` | 合成設定與版本化配方 |
| `src/track-layout.js`, `tools/track-layout.json` | 軌道路網來源與匯出快照（測試比對兩者一致） |
| `src/factory-layout.js`, `src/module-editor.js` | 模組型錄、預覽與部署、接面檢查、布局儲存 |
| `src/rail-modules.js`, `src/rail-model.js`, `src/rail-network.js` | 軌段定義、3D 軌道與手臂路徑 |
| `src/sim.js` | 事件排程、移動 / 動作 / 資源預約、驗證 |
| `src/playback.js` | 同一模擬時鐘的回放狀態 |
| `src/machine-status.js` | 機台三色狀態燈的顏色與文案對應 |
| `src/production-status.js` | 工單顏色、進度、機台占用與故障碼摘要 |
| `src/monitor.js` | 監視工作區、機內加工區與機外全景鏡頭座標 |
| `src/machining-animation.js` | 隨模擬 tick 重現的加工動作與連續工序範圍 |
| `src/execution-ledger.js` | 執行確認與占用保留契約 |
| `src/hermes-server.js` | dev server 的 `/hermes/*` 中介：白名單、簽章、SSE 轉送 |
| `src/hermes-panel.js`, `src/hermes-session.js` | Hermes 面板畫面；對話通訊與狀態：串流、續傳、補送工具結果、排隊順位 |
| `src/hermes-tools.js`, `src/hermes-timing.js` | 工具執行器：訂單與草稿版號檢查、同一呼叫只執行一次；規劃計時：送出、排隊、工具往返、方案可確認 |
| `src/production-run.js`、`services/production/store.js` | 批次事件狀態、交易核對與資料持久化 |
| `tests/sim.test.js` | 新模擬核心測試 |
| `factory-agent-proposal.html`, `test-demo.cjs` | v1.74 企劃書與舊 2D 原型 |

技術選型參考 [Three.js 官方安裝說明](https://threejs.org/manual/pages/installation.html) 與 [Vite 官方指南](https://vite.dev/guide/)。
