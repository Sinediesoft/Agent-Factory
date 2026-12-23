// @ts-check
// 批次帳的資料契約（P8-5）。只有 JSDoc 型別，沒有執行時程式：瀏覽器、伺服器與測試共用同一份形狀。
// 外部送進來的 JSON 仍由執行時檢查（plan-approval.js 的 verifyPlan、production-run.js 的 check、store.js），型別不取代它們。
// 欄位名稱沿用批次帳既有格式：事件與交易是 snake_case，批次快照是 camelCase。

/**
 * 一道工序：哪一件在哪台機台做配方第幾道，start／end 是加工起點與終點的 tick
 * @typedef {object} Operation
 * @property {string} id 例如 P01-cut-01，改排不換
 * @property {string} piece
 * @property {string} step
 * @property {number} index 配方第幾道，從 1 起算
 * @property {string} station
 * @property {number} start
 * @property {number} end
 */

/**
 * 一版排程。第 1 版從頭生效，之後每一版由一筆 schedule.revised 事件發布
 * @typedef {object} Revision
 * @property {number} revision 版號，整數，從 1 起
 * @property {number} effectiveSeq 發布那筆事件的 seq（第 1 版是 1）
 * @property {number} effectiveTick 發布那筆事件的 sim_tick（第 1 版是 0）
 * @property {Operation[]} operations
 * @property {number} durationTicks
 * @property {{ piece: string, tick: number }[]} isolate 到這一版為止累計隔離的工件
 */

/**
 * 批次的情境：讀值注入（scenario-readings.js 的 presetScenario）
 * @typedef {object} Scenario
 * @property {string} name
 * @property {number} seed
 * @property {object[]} inject
 */

/**
 * @typedef {object} RunSettings
 * @property {number} recognitionRetries
 * @property {{ datamatrix: number, ocr: number }} thresholds
 * @property {{ timeoutMs: number, retries: number, backoffMs: readonly number[] }} mes
 */

/**
 * 外部工單（work-order.js 讀入後的形狀）。source＋externalId＋version 認一份工單，orderId 是對應的示範單
 * @typedef {object} WorkOrder
 * @property {string} source
 * @property {string} externalId
 * @property {number} version 正整數
 * @property {string} orderId
 * @property {{ id: string, version: string }} recipe
 * @property {number} quantity
 * @property {number} dueMinutes 從開工起算的相對交期
 */

/**
 * 方案核准（plan-approval.js）。庫存的每一項變動都要有出處：stockBefore ＋ 增購 ＋ 手動調整 ＝ 送出的庫存
 * @typedef {object} Approval
 * @property {string} id 一次核准一個，重送同一個 id 只會得到同一批
 * @property {string} draftId
 * @property {number} draftRevision 草稿版號，整數
 * @property {string} simulator 排程器版本（config.js 的 DEMO.version）
 * @property {number} completedTick
 * @property {WorkOrder | null} workOrder
 * @property {Record<string, number>} stockBefore
 * @property {Record<string, number>} stockEdits
 * @property {{ type: string, quantity: number, price: number, subtotal: number }[]} purchases
 * @property {number} purchaseTotal
 */

/**
 * 批次快照。建批時寫進批次帳；之後只有 schedule.revised 會在 revisions 補一版，其他欄位不改。
 * P7-1 以前的舊批沒有 routingVersion 與核准內容
 * @typedef {object} Run
 * @property {string} id
 * @property {string} orderId
 * @property {string} recipeCode
 * @property {string} date
 * @property {string} [createdAt] 批次帳建批的 ISO 時間；newRun 剛產生、還沒建批時沒有
 * @property {Scenario} scenario
 * @property {RunSettings} settings
 * @property {string} [routingVersion]
 * @property {Revision[]} revisions 最後一版是最新版本
 * @property {string} [recipeVersion]
 * @property {object} [layout]
 * @property {object} [resources]
 * @property {Approval} [approval]
 */

/**
 * 建批的請求：沒有 id、date 與 createdAt（批次帳配）。plan-approval.js 的 batchInput 產生，伺服器用 verifyPlan 重算
 * @typedef {Omit<Run, 'id' | 'date' | 'createdAt' | 'approval'> & { approval: Approval }} BatchInput
 */

/**
 * @typedef {'production.started' | 'recognition.completed' | 'mes.track_in' | 'mes.track_out' | 'interlock.raised'
 *   | 'production.resumed' | 'production.terminated' | 'production.completed' | 'schedule.revised'
 *   | 'schedule.published' | 'intervention.recorded'} EventType
 */

/**
 * 一筆入帳事件。event_id 由 domain/event-ids.js 建立，批次帳與 MES 依它去重；其餘欄位依 type 不同
 * @typedef {object} ProductionEvent
 * @property {string} event_id
 * @property {string} production_run_id
 * @property {string} order_id
 * @property {number} schedule_revision 入帳當時生效的排程版號
 * @property {number} seq 批次帳依寫入順序連號，從 1 起
 * @property {EventType} type
 * @property {string} [occurred_at] ISO 時間；只有 production-run.js 的 makeEvent 會帶，驅動端送的與 MES 確認事件都沒有
 * @property {number} sim_tick
 * @property {string} [operation_id]
 * @property {string} [station] MES 確認的進出站事件帶的機台
 * @property {number} [attempt]
 * @property {number} [revision] schedule.revised 發布的新版號
 * @property {string} [reason]
 * @property {string} [action]
 * @property {import('./capture.js').Reading} [reading] recognition.completed 的讀值
 * @property {string} [result] recognition.completed 的判定（match、mismatch、unreadable、low_confidence）
 * @property {string} [operator]
 * @property {string} [note]
 */

/**
 * 驅動端送出的事件：還沒有 seq（批次帳配）；其他欄位依 type 不同，例如 schedule.revised 另帶 plan
 * @typedef {Omit<ProductionEvent, 'seq'> & Record<string, unknown>} EventDraft
 */

/**
 * MES 交易（批次帳 transactions 表的檢視）
 * @typedef {object} Transaction
 * @property {string} event_id
 * @property {string} method MES 寫入：publish_schedule、track_in、track_out、report_exception（讀取不記帳）
 * @property {'pending' | 'running' | 'confirmed'} state
 * @property {number} attempts
 * @property {number} retries_left
 * @property {boolean} exhausted
 * @property {string | null} next_retry_at
 * @property {string | null} last_error
 * @property {object | null} result
 * @property {number | null} event_seq
 * @property {string} created_at
 * @property {string} updated_at
 */

/**
 * @typedef {'ready' | 'running' | 'stopped' | 'completed' | 'terminated'} RunStatus
 */

/**
 * 一道工序摺疊後的進度
 * @typedef {object} OperationProgress
 * @property {ProductionEvent[]} recognitions
 * @property {boolean} trackIn
 * @property {boolean} trackOut
 * @property {boolean} replaced
 * @property {ProductionEvent | null} release
 */

/**
 * 事件摺疊後的批次狀態（production-run.js 的 foldRun）
 * @typedef {object} BatchState
 * @property {RunStatus} status
 * @property {number} tick
 * @property {number} seq 最後一筆入帳事件的序號
 * @property {number} revision 摺疊到最後生效的排程版號
 * @property {number} published MES 已確認的最新派工版本（0 是還沒確認）
 * @property {Record<string, OperationProgress>} operations
 * @property {ProductionEvent | null} interlock
 * @property {string[]} done
 * @property {string[]} isolated
 * @property {object} counts
 * @property {object} ignored
 * @property {{ event_id: string, seq: number, reason: string } | null} fault
 * @property {object[]} pending
 */

/**
 * 一批的完整檢視：批次帳 getRun、GET /production/runs/{id} 的內容
 * @typedef {object} BatchView
 * @property {Run} run
 * @property {ProductionEvent[]} events
 * @property {Transaction[]} transactions
 * @property {BatchState} state
 */

/**
 * 生產服務的拒絕。HTTP 另帶 status；網路斷了是 offline，回的不是 JSON 是 bad_response
 * @typedef {{ ok: false, code: string, message?: string, status?: number }} Rejection
 */

/**
 * 生產服務的回覆：成功 { ok: true, ...內容 }，拒絕見 Rejection。型別檢查沒開 strict（tsconfig.json），
 * 聯集無法依 ok 收窄，所以寫成一個物件：ok 之後讀 code、message 或內容
 * @template T
 * @typedef {{ ok: boolean, code?: string, message?: string, status?: number } & Partial<T>} Reply
 */

/**
 * 批次帳（services/production/store.js 的 ProductionLedger）給驅動端直連用的部分（production-client.js 的 ledgerClient）。
 * 拒絕回 { ok: false, code }，儲存層出錯才丟例外
 * @typedef {object} Ledger
 * @property {() => string | null} latestRunId
 * @property {(id: string) => BatchView | null} getRun
 * @property {(input: BatchInput) => Reply<{ run: Run, replayed?: boolean }>} createRun
 * @property {(id: string, body: EventDraft) => Reply<{ event: ProductionEvent, replayed?: boolean }>} appendEvent
 * @property {(id: string, method: string, body?: object) => Promise<Reply<Record<string, any>>>} callMes
 */

/**
 * 驅動端（production-driver.js）需要的生產服務：HTTP 的 productionClient 與直連的 ledgerClient 都要有
 * @typedef {object} LedgerApi
 * @property {() => Promise<Reply<{ id: string | null }>>} latest 最新一批的代號
 * @property {(id: string) => Promise<Reply<BatchView>>} get
 * @property {(input: BatchInput) => Promise<Reply<BatchView>>} create
 * @property {(id: string, body: EventDraft) => Promise<Reply<Record<string, any>>>} event 回入帳的事件或重複
 * @property {(id: string, method: string, body?: object) => Promise<Reply<Record<string, any>>>} mes 回交易與 MES 結果
 * @property {(input: BatchInput) => Promise<Reply<object>>} [verify] 只有 HTTP 有：瀏覽器套用前請伺服器重算；伺服器推進時自己核對
 */

export {};
