# 私有服務的升版、還原與回退

這份手冊說明私有主機上 Factory 的升版前快照、升版、回退、新卷還原與人工復線。範圍只有 Factory 自己的 Compose 專案 `agent-factory`，設定在 [deploy/compose.factory.yaml](../deploy/compose.factory.yaml)。Pages 與 Mail-Agent 不在範圍內。

備份工具是 [server/backup.js](../server/backup.js)。它整卷備份兩個 SQLite（含 WAL）、截圖、讀值與 `versions.json`，還原只寫新的空資料夾，不覆蓋任何資料卷。

## 開始前

你需要這些東西：

- 私有主機上的 Docker 與 `docker compose`。
- 每個版本一個發布資料夾。資料夾裡放同一個 commit 的 `compose.factory.yaml` 與 `tailscale-serve.json`，以及 `factory.env`。
- 主機上有兩個版本的映像：`agent-factory:<commit>` 與 `agent-factory-capture:<commit>`。
- `factory.env` 的 `FACTORY_BACKUP_DIR` 是絕對路徑，容器內 uid 1000 要能寫。
- 一台授權裝置，能從 tailnet 開私有服務的 `/`。人工復線與畫面核對都在這台做。

本手冊用這些名稱：

| 名稱 | 意思 |
|---|---|
| `<NEW>` | 候選版的 commit，下文簡稱「候選版」 |
| `<PREV>` | 上一個已知可用版本的 commit，下文簡稱「上一版」 |
| `$REL_NEW`、`$REL_PREV` | 兩個版本的發布資料夾 |
| 資料卷 | `agent-factory_factory_data`，容器內是 `/data` |
| 備份資料夾 | `FACTORY_BACKUP_DIR`，容器內是 `/backups` |

在有 repo 的機器上取出某個版本的部署檔，再複製到私有主機的發布資料夾：

```sh
git archive <commit> deploy/compose.factory.yaml deploy/tailscale-serve.json deploy/factory.env.example | tar -x --strip-components=1 -C "$REL"
```

`factory.env` 依 `factory.env.example` 填寫，不進 git。兩個發布資料夾的 `factory.env` 只能差 `FACTORY_VERSION` 一行。用 `diff "$REL_PREV/factory.env" "$REL_NEW/factory.env"` 確認。用 `git diff <PREV> <NEW> -- deploy/` 看候選版有沒有新增必填變數。

每次進入發布資料夾後，先定義 `dc`：

```sh
cd "$REL"
dc() { docker compose -f compose.factory.yaml --env-file factory.env "$@"; }
```

私有主機如果另有覆寫檔，`dc` 要帶上同一組 `-f`。P7-live 在 `c4bf1e4` 的發布資料夾用覆寫檔 `compose.tune.yaml` 把取像 CPU 調到 1.5、權重 512。`e2fcf90` 起的 `compose.factory.yaml` 已含同樣的值，之後版本的發布資料夾不用這個覆寫檔。回到 `c4bf1e4` 時，`dc` 要帶 `-f compose.factory.yaml -f compose.tune.yaml`。

**P8 的上一個已知可用版本。** P7-live 在私有主機跑的是 `c4bf1e4` 的映像，24 小時觀察在 2026-12-24 通過。`e2fcf90` 只改了 Compose 的取像 CPU 上限，程式和 `c4bf1e4` 相同。`e2fcf90` 到 P8-6 候選版之間，`deploy/` 沒有任何變動。主機上實際的版本以 `versions.json` 的最後一筆為準。

2026-12-24 主機已升到 `b66fa3a`，結果見「實測紀錄」。它的 24 小時觀察通過之前，上一個已知可用版本仍是 `c4bf1e4`。入口容器 `net` 與 `tailscale` 是 P7-live 從 `c4bf1e4` 的發布資料夾建的，`tailscale` 還掛著那裡的 `tailscale-serve.json`，升版時用 `--no-deps` 沒有重建它們。所以 `c4bf1e4` 的發布資料夾不能刪，回退也要用它。

## 什麼時候回退

| 情況 | 處理 |
|---|---|
| 越權、既有服務異常、佇列遭改、OOM、核帳不符 | 立即隔離並回退 |
| 主機 CPU 連續 5 分鐘高於 85%、可用記憶體低於 512 MiB、可用磁碟低於 15%，或延遲超標 | 先停新任務。下一個 5 分鐘仍超標就回退 |
| 郵件或 LINE 因 Factory 等候超過 30 秒 | 停新的 AI 提交。連續兩次超標或既有請求逾時就回退 |
| 升版後 `factory` 一直起不來 | 隔離後回退。`restart: on-failure:5` 累計重開 5 次後就停住，要用 `dc up -d --no-deps factory` 人工啟動 |

延遲超標是指網頁登入或簽章佇列的 P95 超過原基線 × 1.2 + 100 ms。從決定回退到隔離完成，要在 5 分鐘內。

## 1. 查看現況

後面每一節的「確認」都用這些指令：

```sh
dc ps
dc exec factory node -e "fetch('http://127.0.0.1:8080/health/ready').then(r=>r.text()).then(console.log)"
dc exec factory cat /data/versions.json
docker inspect --format '{{.Name}} {{.State.Status}} oom={{.State.OOMKilled}} restarts={{.RestartCount}}' $(dc ps -aq)
```

正常的樣子：

- `dc ps` 的 `factory` 是 `healthy`。
- 就緒檢查回 `"ok":true`，`checks` 裡 `database` 與 `volume` 是 `ok`，`vision` 與 `capture` 是 `ready`。
- `versions.json` 最後一筆的 `factory` 是目前應該在跑的 commit。服務每次啟動時，版本和上一筆不同才追加。
- `oom` 都是 `false`，`restarts` 沒有增加。

升版或回退前，先記下 Factory 以外的容器：

```sh
docker ps -a --format '{{.ID}} {{.Names}} {{.Label "com.docker.compose.project"}}' | grep -v ' agent-factory$' | sort > others-before.txt
```

結束後用同一條指令寫 `others-after.txt`，再 `diff others-before.txt others-after.txt`。差異必須是空的。容器 ID 變了，代表那個容器被重建過。

要比對兩份備份的批次時，用備份清單 `manifest.json` 裡的逐批摘要。先在 shell 設定 `FACTORY_BACKUP_DIR`，值和 `factory.env` 相同。下面這條指令列出較晚那份備份裡有變動、新建與不見的批次：

```sh
docker run --rm --network none -v "$FACTORY_BACKUP_DIR:/backups:ro" --entrypoint node agent-factory:<PREV> -e 'const fs=require("fs"), runs=p=>JSON.parse(fs.readFileSync(p+"/manifest.json","utf8")).summary.runs;
const [before,after]=process.argv.slice(1).map(runs), old=new Map(before.map(r=>[r.id,JSON.stringify(r)])), ids=list=>list.map(r=>r.id).join(" ")||"無";
console.log("快照後有變動的批次："+ids(after.filter(r=>old.has(r.id)&&old.get(r.id)!==JSON.stringify(r))));
console.log("快照後新建的批次："+ids(after.filter(r=>!old.has(r.id))));
console.log("快照有、之後不見的批次："+ids(before.filter(r=>!after.some(a=>a.id===r.id))));' /backups/<較早的備份> /backups/<較晚的備份>
```

每一批的摘要含 UID、最後序號、事件數、交易數、未決數，以及快照、事件與交易的雜湊。「之後不見的批次」必須是「無」。

## 2. 做升版前快照

前置條件：

- 目前在跑的版本的發布資料夾。
- 最好沒有生產中的批次。在授權裝置的生產列確認。有的話先等它做完。等不了時照常做，升版後依第 7 節復線。

步驟：

1. 進入目前版本的發布資料夾，定義 `dc`。
2. 停掉服務。備份工具在服務開著時會拒絕，並回「還有程序在用，先停服務再備份」。

	```sh
	dc stop factory
	```

3. 做升版前快照。這一步用的是目前版本的映像，所以一定要在切換發布資料夾之前做。

	```sh
	dc run --rm backup backup --data /data --to /backups --upgrade
	```

4. 記下輸出 JSON 的 `path`、`files`、`batches`、`events`、`transactions` 與 `pending`。
5. 核對快照：

	```sh
	dc run --rm backup verify --from <上一步的 path>
	```

確認成功：

- `path` 以 `/backups/upgrade-` 開頭。
- `verify` 的 exit code 是 0，`files`、`batches`、`events`、`transactions`、`pending` 和第 4 步相同。

`--upgrade` 的快照不會被自動刪除。一般備份只留最近七份。

## 3. 升版

前置條件：

- 第 2 節的快照已通過核對。
- 候選版的兩個映像已在 `images.yml` 用同一個 commit 試跑過，23 項全過。
- 兩個映像已載入私有主機，做法見下面。
- `$REL_NEW` 已備妥，`factory.env` 只差 `FACTORY_VERSION`。

### 把映像搬到主機

映像要在 x86_64 的 Linux 上建置。P7-live 與 P8 都用分支 `p7-live-images` 上的 `.github/workflows/export-images.yml`，主線上沒有這個檔。它在 GitHub Actions 建出兩個映像，用 `tools/p7-image-smoke.mjs` 試跑這兩個映像本身，再把 `docker save` 的壓縮檔、映像 ID 與雜湊存成 artifact，保留 3 天。它不推到任何映像倉庫。沒有 Actions 可用時，照檔案裡的 `docker build` 與 `docker save` 在別台 x86_64 Linux 手動做。

1. 在 `p7-live-images` 分支，把這個檔的 `SOURCE` 改成 `<NEW>` 的完整 commit，`TAG` 改成 `<NEW>`。提交並推送。只有改到這個檔的推送會觸發它。
2. 等 run 成功，試跑 23 項全過。
3. 下載 artifact：

	```sh
	gh run download <run-id> -n agent-factory-images-<NEW> -D factory-images-<NEW>
	```

	`export/` 裡有壓縮檔、`images.txt` 與 `SHA256SUMS`，`smoke/report.json` 是試跑結果。
4. 把 `export/` 的三個檔複製到私有主機，在主機上執行：

	```sh
	sha256sum -c SHA256SUMS
	docker load -i agent-factory-images-<NEW>.tar.gz
	docker image inspect -f '{{index .RepoTags 0}} {{.Id}}' agent-factory:<NEW> agent-factory-capture:<NEW>
	```

	雜湊要是 `OK`，最後一條印出的兩個 ID 要和 `images.txt` 相同。載入後可以刪掉壓縮檔。上一版的映像留在主機上，回退要用。

### 升版步驟

1. 進入候選版的發布資料夾，定義 `dc`：

	```sh
	cd "$REL_NEW"
	dc() { docker compose -f compose.factory.yaml --env-file factory.env "$@"; }
	```

2. 只重建 `factory` 與 `capture`，入口容器 `tailscale` 與 `net` 不動。先預覽：

	```sh
	dc up -d --no-deps --dry-run factory capture
	```

	列出的容器只能有 `agent-factory-factory-1` 與 `agent-factory-capture-1`。預覽的輸出也會寫 `Recreated`、`Started`，但容器沒有被動到。確認後才執行：

	```sh
	dc up -d --no-deps factory capture
	```

	一定要加 `--no-deps`。`factory` 與 `capture` 依賴 `net`，而入口容器可能是用別的發布資料夾或覆寫檔建的。不加時 Compose 可能連 `net` 一起重建，`factory` 與 `capture` 會換到新的網路命名空間，`tailscale` 卻還留在舊的，入口就連不到服務。

3. 依第 1 節確認現況。
4. 在授權裝置開 `/`。歷史清單要列出升版前的批次。快照時還在生產的批次會停在「生產服務重新啟動」，依第 7 節復線。
5. 依第 8 節觀察至少 30 分鐘，涵蓋一次郵件週期，之後再觀察 24 小時。

升版成功時，`versions.json` 最後一筆是 `<NEW>`，就緒檢查回 `"ok":true`，第 8 節的檢查全部通過。任何一項失敗，就依第 4 節回退。

## 4. 回到上一個已知可用版本

這一節適用於資料格式相容的情況。先用下面的指令看兩版之間的資料格式差異：

```sh
git diff <PREV> <NEW> -- services/production/ services/mes/mock-mes.js services/vision/store.js server/versions.js server/backup.js
```

差異只有 `create table if not exists` 或 `create index if not exists` 這類加法，而且既有欄位、事件 ID 與截圖路徑都沒變，才算相容。`e2fcf90` 到 P8-6 候選版只多了 `transactions_by_run` 索引，上一版的程式照樣讀寫。不相容時改走第 6 節。

步驟：

1. 隔離新增負載。進入 `$REL_NEW`，定義 `dc`，再執行：

	```sh
	dc stop factory capture
	```

	入口本身有問題時，另外執行 `dc stop tailscale`。用 `dc ps -a` 確認這幾個容器都已停止。
2. 留下候選版的資料。這一步仍用候選版的映像，它讀得懂自己寫的資料：

	```sh
	dc run --rm backup backup --data /data --to /backups --upgrade
	```

	記下輸出的 `path` 與 `pending`。
3. 換回上一版。上一版的發布資料夾有覆寫檔時，`dc` 要帶同一組 `-f`，見「開始前」。

	```sh
	cd "$REL_PREV"
	dc() { docker compose -f compose.factory.yaml --env-file factory.env "$@"; }
	dc up -d --no-deps --dry-run factory capture
	```

	和第 3 節第 2 步一樣，列出的容器只能有 `factory` 與 `capture`。確認後執行 `dc up -d --no-deps factory capture`。
4. 依第 1 節確認現況。`versions.json` 要在 `<NEW>` 之後多一筆 `<PREV>`。
5. 在授權裝置的瀏覽器開 `/production/status`。回覆裡的 `pending` 要和本節第 2 步的 `pending` 相同。不同時，先在停線面板逐筆核對待確認交易，再繼續。
6. 用第 1 節的比對指令，比較第 2 節的升版前快照與本節第 2 步的備份。「之後不見的批次」必須是「無」。有變動的批次只能是升版期間做過或復線過的批次。
7. 在授權裝置開 `/`，打開 D 視覺品管頁，抽看舊批次的截圖。
8. 停在「生產服務重新啟動」的批次，依第 7 節復線。
9. 依第 8 節檢查其他服務，並觀察至少 15 分鐘。

## 5. 還原到新卷

這一節用在三種情況：資料卷損壞、資料格式不相容（第 6 節），或要驗證一份備份。還原不會覆蓋任何既有的卷。

前置條件：

- 要還原的備份在備份資料夾裡。
- 用「寫出這份備份的版本」的發布資料夾。還原會用那一版的批次帳程式，以原事件 ID 重送全部事件，新增必須是 0 筆。
- `factory` 已停止。

步驟：

1. 進入寫出備份的那一版的發布資料夾，定義 `dc`。
2. 核對備份：

	```sh
	dc run --rm backup verify --from /backups/<備份>
	```

3. 建一個新的空卷，名稱自訂，例如加上日期：

	```sh
	docker volume create agent-factory_factory_data_<日期>
	```

4. 還原到新卷。目標不是空的時候，工具會拒絕。

	```sh
	dc run --rm -v agent-factory_factory_data_<日期>:/restore backup restore --from /backups/<備份> --data /restore
	```

	輸出的 `added` 必須是 0。`batches`、`events`、`transactions`、`pending` 要和第 2 步相同。`resent` 是重送的筆數。
5. 讓服務改用新卷。在發布資料夾建立 `compose.restore.yaml`：

	```yaml
	volumes:
	  factory_data:
	    external: true
	    name: agent-factory_factory_data_<日期>
	```

6. 改用兩個檔定義 `dc`，先確認合併後的設定，再啟動：

	```sh
	dc() { docker compose -f compose.factory.yaml -f compose.restore.yaml --env-file factory.env "$@"; }
	dc config | grep -A3 'factory_data:'
	dc up -d --no-deps factory capture
	```

	`dc config` 的輸出要顯示 `external: true` 與新卷的名稱。之後每一條 `dc` 指令都要帶 `compose.restore.yaml`。這個覆寫做法還沒有在映像試跑或演練裡驗過，待確認。
7. 依第 1 節確認現況。在授權裝置確認歷史清單列出備份裡的批次，`/production/status` 的 `pending` 和第 4 步的輸出相同，並抽看截圖。

未決的 MES 交易在還原時原樣保留，服務啟動後用原事件 ID 核對。履歷同步開著時，還原到較早的進度會讓同步把那些批次標成 `remote_ahead` 並停送。用 `dc exec factory node server/sync-admin.js status` 查看。核帳後用 `dc exec factory node server/sync-admin.js resume <批號>` 解除。同步預設是關的。

## 6. 格式不相容時，封存原卷，另卷還原

候選版寫出上一版讀不懂的資料時，不要讓上一版開原卷。

步驟：

1. 依第 4 節第 1 步隔離。
2. 封存候選版的資料。仍在 `$REL_NEW` 執行，候選版的映像讀得懂它自己的格式：

	```sh
	dc run --rm backup backup --data /data --to /backups --upgrade
	```

	記下 `path`，下面稱為「封存備份」。
3. 保留原卷 `agent-factory_factory_data`，不要掛給上一版，也不要刪。不要執行 `docker volume rm`、`docker volume prune` 或 `docker compose down -v`。在維運紀錄寫下原卷名稱與封存原因。
4. 進入 `$REL_PREV`，把第 2 節的升版前快照依第 5 節還原到新卷並啟動。
5. 核對快照之後的交易。用第 1 節的比對指令，比較升版前快照與封存備份。輸出的「有變動的批次」與「新建的批次」，就是新卷裡沒有的工作。
6. 和操作人逐批決定要重做，還是記為遺失。私有服務的 MES 只能是 Mock MES，它的實績也在同一個卷裡，所以沒有外部 MES 要對帳。目前沒有工具能把快照後的交易補進舊格式的卷，待確認。
7. 依第 8 節檢查其他服務，並觀察至少 15 分鐘。沒有恢復就維持 Factory 停用。

## 7. 半途的批次要人工復線

服務啟動時，還在生產的批次會記一次停線，原因是 `service_restart`，畫面顯示「生產服務重新啟動」。未決的 MES 交易用原事件 ID 核對。批次在有人恢復之前不會推進。取像程序失聯超過 30 秒時，也會停線一次，原因是 `capture_lost`，處理方式相同。

前置條件：

- 第 1 節的就緒檢查裡 `capture` 是 `ready`。
- 授權裝置能開 `/`。

步驟：

1. 在授權裝置開 `/`。
2. 頁面是唯讀時，按 **接手控制**。
3. 在停線面板確認原因與待確認交易。
4. 填寫操作人。
5. 按 **恢復生產**。

**恢復生產** 按不下去時，畫面會寫原因：

- 「還有 MES 交易沒確認」：按 **重試 MES**，或等服務核對完未決交易。
- 「辨識相機還沒綁好，請稍候」或「取像程序沒有就緒」：等取像程序就緒，再用第 1 節確認。
- 「停線原因還沒排除」：辨識停線要先處置那一道，例如按 **重新辨識**、**換件** 或 **隔離並重排**。最後一次讀值一致，或那件已隔離，才能恢復。

復線成功時，批次回到生產中並做完，序號連續，沒有重複報工。以 SO-001 為例，辨識一致、有效進站、有效出站各 42 筆，交易 85 筆全部確認。做完後 `/production/status` 的 `pending` 是 0。

不要手動改 SQLite，也不要讓批次跳過停線自己恢復。

## 8. 只回退 Factory，不動其他服務

規則：

- 只用 `dc` 操作 `agent-factory` 專案。
- 不清共用佇列，不重啟 Docker，不重新部署 Mail-Agent，不動 Mail-Agent 的容器、網路與卷。
- 不執行 `docker system prune`、`docker volume prune` 或 `docker compose down -v`。
- Factory 的簽章金鑰檔 `factory_hmac` 保持原樣。

回退後檢查：

1. 依第 1 節比對 Factory 以外的容器清單，差異必須是空的。
2. 第 1 節的 `docker inspect` 沒有新的 OOM，`restarts` 沒有增加。
3. 重跑七項共存檢查：既有容器、網頁登入、郵件與 LINE、Hermes、原 Factory API、容量、新網站。網頁登入與簽章佇列各自的 P95 不超過原基線 × 1.2 + 100 ms。新增的逾時、5xx、異常重啟與 OOM 都是 0。七項的量法記在 P3.5 計畫與 P7-live 紀錄，兩者都不進版控。寫成可重跑的指令，待確認。
4. 觀察至少 15 分鐘。
5. 沒有恢復時，執行 `dc stop tailscale factory capture`，維持 Factory 停用。

## 實測紀錄

下表是 P8-6 候選版的演練結果，舊版是 `e2fcf90`。右欄是 P7 T08 在 `4f2a3b3` 的結果。T08 在 Mac 上用子程序跑 `server/index.js`，沒有 Docker。映像本身另由 CI 試跑 23/23。原始紀錄在 `.local/evidence/p7-check-20261222/`，不進版控。

| 項目 | P8-6 | P7 T08 參考 |
|---|---|---|
| 升版前快照的檔案、批次、事件、交易、未決數 | 103 個檔、2 批、事件 152 筆（完成那批 129、半途那批 23）、交易 100 筆全部確認、未決 0。候選版開卷後半途那批未決仍是 0，事件多 1 筆服務重啟停線 | 升版時半途那批的未決數，在候選版開卷後相同 |
| 升版後就緒時間 | 候選版開舊卷 0.4 秒就緒；全新空卷 1.8 秒 | 全新空卷 0.4 秒就緒 |
| 半途批次復線 | 停在服務重啟待恢復，恢復後做完：42 道都辨識、進出站，85 筆交易，序號連續、不重複報工。舊批摘要不變 | 停線待恢復，恢復後做完，舊批摘要不變 |
| 回退後就緒與舊批比對 | 壞版本啟動 5 次都退出、沒有就緒，兩庫與截圖不變。換回候選版 0.4 秒就緒（從第一次啟動壞版本算起 0.8 秒），再跑一批完成。退回舊版：升版前快照還原到新卷，新增 0、未決相同，舊版 0.4 秒就緒並做完半途那批 | 換回後就緒，再跑完一批 |
| 新卷還原的重送與新增 | 備份 173 個檔、2 批、未決 0，還原重送 260 筆、新增 0。兩庫逐批與截圖相同，新卷 0.4 秒就緒並再跑完一批 | 備份 173 個檔，重送 260 筆，新增 0 |
| 隔離耗時 | 0 秒，門檻 5 分鐘。收到 SIGTERM 自己收尾，服務、取像瀏覽器、入口的埠都關掉 | 0.1 秒，門檻 5 分鐘 |
| 其他服務的變動 | 演練沒有起 Mail-Agent。同步驗收另在獨立的 Postgres 跑，跑完停掉 | 演練沒有起 Mail-Agent |
| 磁碟塞滿 | 批次帳先寫不進去。塞滿 20 秒內事件 0 筆增加，服務沒當掉；騰出空間後同一批自己做完，兩庫完整、圖檔不缺 | 截圖先寫不進去，讀不到三次後停線；重新辨識一致後恢復並做完 |
| 唯讀卷 | 起不來（`unable to open database file`），資料不變 | 同左 |

**私有主機升版（2026-12-24）**　照第 2、3 節從 `c4bf1e4` 升到 `b66fa3a`，升版前沒有生產中的批次。快照 257 個檔、3 批、事件 387 筆、交易 255 筆、未決 0，核對相同。預覽只列出 `factory` 與 `capture`，Factory 以外 21 個容器的清單前後相同。`factory` 停機約 30 秒，`versions.json` 最後一筆是 `b66fa3a`，升版前的 3 批都在。升版後觀察 31 分鐘：網頁登入 P95 656 ms、簽章佇列 P95 849 ms，上限 792 與 915，各 186 次全部 200，新增的 5xx、重啟與 OOM 都是 0。升版後沒有在主機上跑新批次。原始紀錄在 `.local/evidence/p8-live-20261224/`，不進版控。

**磁碟塞滿時要注意**　哪個寫入先碰到空間不足有先後競爭。P7 是截圖先失敗，畫面會停線。P8-6 兩次都是批次帳先失敗：畫面看起來還在跑，但整批不推進。

- 服務記錄每 2 秒寫一行 `批次帳失敗：database or disk is full`。訊息依原因不同，例如配額用完可能是 `disk I/O error`。
- `/health/ready` 回 503：`checks.database` 是 `write_failed`，`writeFailure` 帶最後一次失敗的時間與訊息。資料卷變唯讀時 `checks.volume` 也是 `failed`。
- 騰出空間、下一筆寫進去後，就緒馬上回到 200，同一批自己接著做。
- 就緒只算最近 60 秒內的寫入失敗。生產中服務每 2 秒重試，磁碟一直滿就一直是 503。批次停著、沒有寫入時看不出來，最後一次失敗過 60 秒後就緒會回到 200，這時要另看主機剩餘空間（回退條件是可用磁碟低於 15%）。
- `/health/live` 與 Docker 的健康檢查不看寫入，容器不會因為磁碟滿而重啟。

修正前的版本（`fefb8e9` 及更早，含 P7 的 `e2fcf90`）沒有這些：記錄寫的是 `批次帳失敗：cannot rollback - no transaction is active`，原本的空間不足被蓋掉，就緒照樣回 `database ok`、`volume ok`。在舊版看到批次卡住、記錄一直出現這行時，先看主機剩餘空間。
