# 0004 JavaScript 漸進加型別，不全量轉 TypeScript

2026-12-23 採用，P8-5。

## 決定

程式維持 JavaScript 與 ESM。型別寫在 JSDoc，由 `tsc` 以寬鬆模式檢查。[tsconfig.json](../../tsconfig.json) 的 `strict` 與 `checkJs` 都是 `false`。只有第一行是 `// @ts-check` 的檔會報錯。

- 共用的資料形狀放在 [src/contracts/](../../src/contracts/)。契約檔只能有 JSDoc 與一行 `export {}`。
- 必須受檢的檔列在 [tools/architecture.mjs](../../tools/architecture.mjs) 的 `TYPED`。`src/contracts/`、`src/domain/`、`src/application/`、`src/scene/` 四個資料夾整個受檢，之後放進去的檔也一樣。
- 外部送進來的 JSON 仍由執行時檢查驗證。型別不取代 `verifyPlan`、`check` 與 `store.js` 的檢查。

## 背景

P8-5 實測過三種設定。全專案開 `strict` 有 5538 個錯，只開 `strictNullChecks` 有 1627 個，寬鬆模式有 379 個。P8 的範圍明訂不做全量轉 TypeScript。

## 原因

- 私有服務直接用 Node 執行原始碼，不需要建置步驟。ESM 匯入路徑不變。
- 型別的力量放在邊界。錯版號、漏必要欄位，以及 Blob、base64、Buffer 混用，都會讓 `npm run typecheck` 失敗。`tests/p8-architecture.test.js` 有 10 個 `tsc` 反例證明這一點。
- `check:boundaries` 會擋受檢檔拿掉 `// @ts-check`，也會擋整檔 `@ts-nocheck`。

## 代價

- P8-6 交接時，203 個原始檔裡只有 23 個受檢。P6 凍結檔不能加 `// @ts-check`，所以 `src/recognition.js` 不在受檢範圍。其他檔只提供推斷出來的型別，不報錯。
- `Reply` 的內容欄位全是可選。寬鬆模式下 `!r.ok` 不會收窄型別，所以直連來源回錯形狀時擋不住。少了整個方法則擋得住。
- 受檢檔開 `--noImplicitAny` 時約有 740 處隱含 any，P8 沒有清。值來自沒有型別的模組時會推成 any，契約就管不到。P8-6 的品管欄位演練就遇到：`services/vision/service.js` 的讀值來自沒有型別的解碼器，在讀值上多加欄位而不改 `Reading`，`npm run typecheck` 照樣通過。要讓契約在那裡生效，接收解碼結果的變數要標成 `Reading`。

## 重評條件

| 觸發條件 | 先做的最小改動 | 驗收 |
|---|---|---|
| 外部系統開始獨立升版，欄位變更經常造成整合失敗 | 先給交換格式加版本與相容測試，再把高風險核心逐步轉成嚴格的 TypeScript | 舊資料可讀。遇到未知版本時明確拒絕，而且零寫入 |
