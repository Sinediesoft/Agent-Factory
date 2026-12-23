// @ts-check
// 辨識截圖與讀值的契約（P8-5）。只有 JSDoc 型別，沒有執行時程式。
// 同一張 PNG 在三端的形狀不同，不能混用：
//   瀏覽器場景拍的是 Blob（scene/capture.js、vision-capture.js），瀏覽器直接 POST 給 Vision 服務
//   取像頁經 CDP 回伺服器的是 base64 字串（capture-page.js → server/capture.js），只有那一段用
//   伺服器端是 Buffer（server/capture.js → server/runner.js → Vision 服務的 read）

/** @typedef {import('./production.js').BatchView} BatchView */

/**
 * 一欄讀值；讀不到時 text 是 null、confidence 是 0。Vision 服務另帶 box（疊加用）與解碼細節
 * @typedef {{ text: string | null, confidence: number, box?: object }} Field
 */

/**
 * 一次讀值（recognition.js 依它判定）。Vision 服務另帶 capture 與 timing；逾時 timeout 是 true；
 * 驅動端讀不到時帶 error
 * @typedef {object} Reading
 * @property {Field} datamatrix
 * @property {Field} ocr
 * @property {Record<string, number>} [timing] 各段毫秒數
 * @property {boolean} [timeout]
 * @property {string} [error]
 * @property {{ id: string, width: number, height: number, degrade: object | null }} [capture]
 */

/**
 * PNG 的 base64（不含 data: 前綴）。普通字串不能直接當它用，只有 capture-page.js 編碼的地方轉型
 * @typedef {string & { readonly __encoding: 'base64-png' }} Base64Png
 */

/**
 * @typedef {Record<string, number>} ShotTiming 截圖各段毫秒數（render、encode…）
 */

/** @typedef {{ png: Blob, timing: ShotTiming }} BlobShot 瀏覽器場景拍的 */
/** @typedef {{ png: Base64Png, timing: ShotTiming }} WireShot 取像頁經 CDP 回的 */
/** @typedef {{ png: Buffer, timing: ShotTiming }} BufferShot 伺服器端的 */

/**
 * 伺服器請取像頁拍一張：照 view 的版次與換件狀態，在 tick 拍 operationId 第 attempt 次
 * @typedef {object} CaptureRequest
 * @property {BatchView} view 批次帳的 getRun
 * @property {string} operationId
 * @property {number} attempt 第幾次讀，從 1 起
 * @property {number} tick
 */

/**
 * 取像頁掛在 window.factoryCapture 的介面（capture-page.js，伺服器經 CDP 呼叫）
 * @typedef {object} CapturePage
 * @property {Promise<boolean>} ready 3D 模型全部載完
 * @property {(view: BatchView) => Promise<void>} open 換批次：套那一批的布局、綁辨識相機並試拍
 * @property {(request: CaptureRequest) => Promise<WireShot>} shoot
 */

/**
 * 伺服器端的取像程序（server/capture.js 的 createCapture）
 * @typedef {object} Capturer
 * @property {() => { state: 'connecting' | 'ready' | 'down', error: string | null, shots: number }} status
 * @property {(view: BatchView) => Promise<void>} open
 * @property {(request: CaptureRequest) => Promise<BufferShot>} shoot
 * @property {() => Promise<void>} stop
 */

/**
 * Vision 服務（services/vision/service.js 的 createVisionService）
 * @typedef {object} VisionService
 * @property {(request: ReadRequest) => Promise<{ ok: boolean, reading?: Reading, replayed?: boolean, code?: string, message?: string }>} read
 * @property {() => object} status
 */

/**
 * Vision 服務一次辨識的請求（伺服器端）
 * @typedef {object} ReadRequest
 * @property {string} runId
 * @property {string} operationId
 * @property {number} attempt
 * @property {Buffer} png
 */

/**
 * 驅動端一次讀值的請求（production-driver.js 的 reader）
 * @typedef {object} ReaderRequest
 * @property {import('./production.js').Run} run
 * @property {import('./production.js').Operation} operation
 * @property {number} attempt
 * @property {number} tick
 * @property {boolean} replaced 這道工序換過件
 */

export {};
