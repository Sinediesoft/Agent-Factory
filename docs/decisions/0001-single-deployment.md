# 0001 保留單一部署，做模組化單體

2026-12-23 採用，P8 架構可維護性。

## 決定

Agent Factory 維持一個 npm 專案、一份 lockfile、一個版本號。私有部署維持一個 Compose 專案 `agent-factory`，服務是 `net`、`tailscale`、`factory`、`capture`，以及只在備份時跑的 `backup`。不拆 npm workspaces，不拆微服務。

模組之間的邊界改由三項檢查守住：

- [tools/architecture.mjs](../../tools/architecture.mjs) 的分層表，把每個原始檔分到 10 層中的一層。
- `npm run lint` 依分層表擋跨層匯入與未列的套件。
- `npm run check:boundaries` 檢查分層完整、靜態循環為 0，以及映像與 workflow 的路徑。

兩個 workflow 在 `npm test` 前都跑這些檢查。分層的內容見 [ARCHITECTURE.md](../ARCHITECTURE.md)。

## 背景

P8 從 `e2fcf90` 開始。當時的主要問題是程式集中在 `src/app.js`，場景、取像、核准與網路呼叫混在一起。P8-2B 抽出場景之前，`app.js` 有 1735 行。產品規格、P7 的驗收條件與 Compose 拓撲都要保持不變。

## 原因

- 目前只有一個場域、一位維護者，沒有獨立發版的需求。
- 一個版本號讓回退單純。資料卷的 `versions.json` 記下每個開過這份資料的版本，備份也是整卷一起做。
- 拆套件就要維護跨套件的相容矩陣。在沒有獨立發版需求時，這個成本沒有回報。
- 分層檢查在 CI 就能擋下錯的依賴方向，不需要靠套件邊界。

## 代價

- Factory 整體一起發布，也整體一起回退。不能只退場景或只退批次帳。
- 改到 `src/**` 就會觸發 `images.yml`，重建兩個映像並跑映像試跑。
- 所有模組共用一份 lockfile，升級一個依賴會影響全部模組。
- `src/app.js` 仍有約 1146 行，它的共用狀態沒有拆。P8 刻意不把共用狀態改成另一個全域物件來湊行數。

## 重評條件

出現下面的需求時，再評估拆分。取像節點與資料庫的重評條件另見 [0002](0002-shared-scene-two-entries.md) 與 [0003](0003-sqlite-single-writer.md)。

| 觸發條件 | 先做的最小改動 | 驗收 |
|---|---|---|
| 兩個場域要並行不同版本，或不同維護者要分開發布 | 先把 `contracts`、`domain` 拆成 npm workspaces，再依需求拆場景、控制台、API 或取像 | 新版與前版讀寫相容。單獨退回一端時，仍能查舊批 |

P8-6 的三個代表性改動可以各自獨立完成，而且現有部署承載得了實際工作量時，就停止擴充，保留單一部署。
