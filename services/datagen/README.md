# 驗收影像：合成與公開實拍（P6）

用來驗收 Vision 服務的離線影像。正式生產流程不會用到，GitHub Actions 也不需要 Python。

| 檔案 | 內容 |
|---|---|
| `spec.v1.json` | 影像尺寸、種子、數量、擺放與各級劣化的參數範圍 |
| `truth.v1.schema.json` | 每張影像的正解格式 |
| `plan.mjs` | 決定每張印什麼，附微碼模組矩陣 |
| `check.py` | 核對影像雜湊可重現、字元與微碼畫得正確 |
| `render.py` | 依清單畫圖，輸出 PNG、同名的正解 JSON 與 `manifest.json` |
| `photos.v1.json` | 公開照片的來源、雜湊、張數與縮放尺寸 |
| `photos.py` | 照片轉正、縮放，輸出 PNG 與正解清單。只轉檔，不解碼 |
| `photos.mjs` | 讀照片上的微碼並計分，可從一張圖讀出多個 |
| `test_photos.py` | `photos.py` 的檢查 |
| `freeze.mjs` | 寫下並核對正式評分用到的檔案雜湊 |
| `run.mjs` | 解碼整個集合並存下讀值，每次啟動都留紀錄 |
| `score.mjs` | 算分，不解碼 |
| `ocr.py` | PaddleOCR 對照欄，只讀序號，不參與放行 |
| `report.mjs` | 產生報告 |

## 產生樣圖

在專案根目錄執行，輸出放在不進 Git 的 `.local/`：

```bash
uv venv -p 3.12 .local/p6/venv
uv pip install -p .local/p6/venv -r services/datagen/requirements.txt
node services/datagen/plan.mjs sample > .local/p6/plan-sample.json
.local/p6/venv/bin/python services/datagen/render.py .local/p6/plan-sample.json .local/p6/sample
```

開發集把 `sample` 換成 `dev`：正常 1,000 張、反例 600 張，約 800 MB，在 Apple M5 上約 30 秒。產生後核對：

```bash
.local/p6/venv/bin/python services/datagen/check.py .local/p6/plan-dev.json .local/p6/dev
```

## 公開照片

照片沒有放進 Git。來源連結在 `photos.v1.json`，下載後照其中的相對路徑放進 `.local/p6/public-samples/`。

```bash
.local/p6/venv/bin/python services/datagen/photos.py .local/p6/public-samples .local/p6/photos/iphone-dev iphone-dev
node services/datagen/photos.mjs .local/p6/photos/iphone-dev
```

- `iphone-dev` 是開發組，`iphone-test` 與 `metal` 是驗收組。驗收組只能由 `run.mjs final` 解碼。
- 雜湊、張數或碼數不符就停止，不輸出任何檔案。
- 長邊固定縮到 1280，只縮小不放大。這個尺寸只用開發組決定。
- 內容完全相同才算讀對，只忽略 GS1 的分隔字元。同一張圖有兩件內容相同時，要讀到兩個位置才算兩個都對。

## 評分

開發集可以一直重跑，結果放在 `.local/p6/report/`：

```bash
node services/datagen/run.mjs dev
node services/datagen/report.mjs dev
```

正式驗收依序執行，凍結檔要先提交：

```bash
node services/datagen/freeze.mjs write
git add services/datagen/freeze.json && git commit
node services/datagen/plan.mjs accept > .local/p6/plan-accept.json
.local/p6/venv/bin/python services/datagen/render.py .local/p6/plan-accept.json .local/p6/accept
.local/p6/venv/bin/python services/datagen/check.py .local/p6/plan-accept.json .local/p6/accept
node services/datagen/run.mjs final
node services/datagen/report.mjs final
```

- 凍結後，解碼器、門檻、樣板、產生器、算分程式或驗收照片有任何變動，`run.mjs final` 會列出不符的檔案並停止。
- `run.mjs final` 成功一次就不再執行。中途當掉可以重跑同一批，每次啟動都記在 `results/runs.jsonl`。
- 報告的排版可以重跑，讀值檔不能改，`report.mjs` 會核對雜湊。

對照欄可以不跑，報告會寫「沒有跑」。要跑的話另裝環境，放在 `run.mjs` 之後、`report.mjs` 之前，兩個版本各約 2.5 分鐘：

```bash
uv venv -p 3.12 .local/p6/venv-paddle
uv pip install -p .local/p6/venv-paddle paddlepaddle==3.3.1 paddleocr==3.8.0
.local/p6/venv-paddle/bin/python services/datagen/ocr.py .local/p6/report/crops .local/p6/report v5
.local/p6/venv-paddle/bin/python services/datagen/ocr.py .local/p6/report/crops .local/p6/report v6
```

正式驗收時，裁切圖在 `.local/p6/accept-crops`，輸出放 `services/datagen/results`。

## 規則

- **三個集合**：`sample` 只給人看難度，`dev` 用來調整辨識，`accept` 是正式驗收。各用自己的種子。凍結檔提交前，`plan.mjs` 拒絕產生 `accept`。
- **可重現**：每張的亂數只來自正解裡的 `seed`。套件版本固定在 `requirements.txt`，換版本要重新核對雜湊。
- **正解獨立**：正解在畫圖前就決定，不引用 `services/vision`。
- **`serial` 是表面實際印的字**，`piece` 是微碼裡的工件。正常件兩者相同，反例（`confusable`、`wrong_serial`）不同。
- **`params` 是實際抽到的數值**。`blur_px`、`noise` 是標準差，`tilt` 是上緣兩側各內縮的比例，`contrast` 是對比倍率，`occlude_area` 是占標記面積的比例。`glare_at` 是反光中心的畫面座標，`occlude_at` 是透視變形前的座標。
- 參數範圍在看過 P6-2 補強後的成績後不得放寬。要改就升 `version`，並保留舊結果。
