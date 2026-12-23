// @ts-check
// 伺服器端推進正式批次（P7-3，計畫 D5）。時鐘、取像、辨識與報工都在這裡，分頁只看畫面、下指令；分頁全關照樣做完。
// 驅動端跟開發版是同一支（src/production-driver.js），差別是直接呼叫批次帳（ledgerClient）、讀值來自取像程序。
//
// 取像程序失聯時停在關卡，不記辨識；超過 captureHoldMs 記一次停線（capture_lost），相機接回後由人恢復。
// 服務重啟時還在生產的批次記一次停線（service_restart），未決的 MES 交易用原 event_id 核對。
import { ledgerClient } from '../src/production-client.js';
import { createProductionDriver } from '../src/production-driver.js';

const TICK_MS = 50;
const FAULT_MS = 2000;   // 批次帳寫不進去（磁碟滿、唯讀）時隔多久再試
const REBIND_MS = 5000;  // 就緒或停線時相機沒綁好，隔多久再綁
export const CAPTURE_HOLD_MS = 30000;
// 取像自己有時限（重開頁面 60 秒、單張 10 秒，server/capture.js），這裡只防沒有回應
const READ_TIMEOUT_MS = 90000;
const RATE = { min: 1, max: 1800 };

const fail = (code, message) => ({ ok: false, code, message });

// capture：server/capture.js；vision：Vision 服務的 Promise
/**
 * @param {{ ledger: import('../services/production/store.js').ProductionLedger,
 *   capture: import('../src/contracts/capture.js').Capturer | null,
 *   vision: Promise<import('../src/contracts/capture.js').VisionService>,
 *   log: { info: (m: string) => void, warn: (m: string) => void, error: (m: string) => void },
 *   now?: () => number, tickMs?: number, captureHoldMs?: number }} deps
 */
export function createRunner({ ledger, capture, vision, log, now = Date.now, tickMs = TICK_MS, captureHoldMs = CAPTURE_HOLD_MS }) {
  let pausedUntil = 0, reboundAt = 0, stopped = false;
  const jobs = new Set(); // 進行中的指令與建批，關閉時等它們結束
  const track = promise => { jobs.add(promise); promise.finally(() => jobs.delete(promise)).catch(() => {}); return promise; };

  // 批次帳丟例外是儲存層的問題：回報失敗並暫停推進，不在迴圈裡一直重打。包過的函式型別照舊
  /** @template {(...args: any[]) => Promise<any>} F @param {F} fn @returns {F} */
  const guarded = fn => /** @type {F} */ (async (...args) => {
    try { return await fn(...args); } catch (error) {
      pausedUntil = now() + FAULT_MS;
      log.error(`[runner] 批次帳失敗：${error.message}`);
      return fail('internal', error.message);
    }
  });
  const direct = ledgerClient(ledger);
  /** @type {import('../src/contracts/production.js').LedgerApi} */
  const api = { latest: guarded(direct.latest), get: guarded(direct.get), create: guarded(direct.create),
    event: guarded(direct.event), mes: guarded(direct.mes) };

  const cameraReady = () => capture?.status().state === 'ready';
  const cameraProblem = () => capture ? `取像程序沒有就緒：${capture.status().error ?? '連線中'}` : '沒有設定取像程序';
  async function prepare(run) {
    if (!cameraReady()) return { ok: false, error: cameraProblem() };
    await capture.open(ledger.getRun(run.id));
    return { ok: true };
  }
  async function reader({ run, operation, attempt, tick }) {
    /** @type {import('../src/contracts/capture.js').BufferShot} */
    let shot;
    // 沒拿到圖是取像的問題，不能算成讀不到；拿到圖之後讀不出來才照讀不到重讀
    try { shot = await capture.shoot({ view: driver.batch, operationId: operation.id, attempt, tick }); }
    catch (error) { throw Object.assign(error, { hold: true }); }
    const { ok, reading, message, code } = await (await vision).read({ runId: run.id, operationId: operation.id, attempt, png: shot.png });
    if (!ok) throw new Error(`Vision 服務：${message ?? code}`);
    return { ...reading, timing: { ...reading.timing, ...shot.timing } };
  }

  const driver = createProductionDriver({ api, now, reader, prepare, readTimeoutMs: READ_TIMEOUT_MS, captureHoldMs, restartReason: 'service_restart' });

  function tick() {
    if (stopped || now() < pausedUntil) return;
    driver.advance(now());
    if (['ready', 'stopped'].includes(driver.status()) && driver.cameras?.ready === false && cameraReady() && now() - reboundAt > REBIND_MS) {
      reboundAt = now();
      driver.rebind();
    }
  }
  const timer = setInterval(tick, tickMs);
  const restored = track(driver.restore().catch(error => log.error(`[runner] 接不回批次：${error.message}`)));

  // 停線處置：驅動端的 dispositions 先擋，批次帳寫入前同一套規則再擋一次
  const dispose = (name, run) => form => {
    const blocked = driver.dispositions(form)?.[name];
    if (blocked === undefined) return fail('not_stopped', '批次沒有停線');
    return blocked ? fail(blocked, `現在不能做：${blocked}`) : run(form);
  };
  const COMMANDS = {
    start: () => driver.producible() && cameraReady() ? driver.start() : fail('not_producible', cameraReady() ? '批次還沒就緒' : cameraProblem()),
    reread: dispose('reread', ({ operator }) => driver.reread(operator)),
    replace: dispose('replace', ({ operator }) => driver.replace(operator)),
    release: dispose('release', ({ operator, note }) => driver.release(operator, note)),
    retry_mes: dispose('retry_mes', ({ operator }) => driver.retryMes(operator)),
    isolate: dispose('isolate', ({ operator }) => driver.isolate(operator)),
    resume: dispose('resume', ({ operator }) => cameraReady() && driver.cameras?.ready ? driver.resume(operator)
      : fail('capture_lost', cameraReady() ? '辨識相機還沒綁好，請稍候' : cameraProblem())),
    terminate: ({ operator, note }) => ['completed', 'terminated'].includes(driver.status()) ? fail('final', '批次已經結束')
      : driver.terminate('operator', { operator, note }),
  };

  async function run(action, { run_id: runId, operator = '', note = '', rate }) {
    await restored;
    if (action === 'rate') {
      if (!(rate >= RATE.min && rate <= RATE.max)) return fail('bad_request', '倍率不在範圍內');
      driver.setRate(rate);
      return { ok: true };
    }
    if (!Object.hasOwn(COMMANDS, action)) return fail('not_found', `沒有 ${action} 這個指令`);
    if (typeof operator !== 'string' || typeof note !== 'string') return fail('bad_request', 'operator、note 要是文字');
    if (!driver.batch || runId !== driver.batch.run.id) return fail('stale_run', '畫面上的批次不是目前批次，請重新查看');
    if (driver.status() === 'running') await driver.settled(); // 生產中驅動端隨時在做一步，等它做完
    if (driver.busy) return fail('busy', '上一個動作還沒做完');
    const refused = await COMMANDS[action]({ operator, note });
    if (refused?.ok === false) return refused;
    return driver.error ? fail('command_failed', driver.error) : { ok: true };
  }

  return {
    driver, restored,
    command: (action, body) => stopped ? Promise.resolve(fail('closing', '服務正在關閉')) : track(run(action, body)),
    // 建批次：同一個核准回同一批；生產中或停線時不收新批次。批次帳給了代號就回覆，派工與相機在背景接著做，畫面從 live 看進度
    async create(input) {
      await restored;
      if (stopped) return fail('closing', '服務正在關閉');
      const checked = ledger.verifyPlan(input);
      if (!checked.ok) return checked;
      if (checked.replayed) return { ok: true, run: ledger.getRun(checked.replayed).run, replayed: true };
      const blocked = driver.applyBlock();
      if (blocked) return fail('batch_live', blocked);
      return new Promise((resolve, reject) => {
        track(driver.create(input, { onOpen: created => resolve({ ok: true, run: created }) })).then(
          created => resolve(created ? { ok: true, run: created } : fail('create_failed', driver.error)), reject);
      });
    },
    // 跟隨畫面每次輪詢的內容。批次內容不在這裡：version 變了才去讀 GET /runs/{id}
    live() {
      const { wait, error, busy, cameras, isolation, clock } = driver;
      return { run_id: driver.batch?.run.id ?? null, version: ledger.head()?.version ?? null, driving: true,
        tick: clock.tick, rate: clock.rate, wait: wait && { text: wait.text, recognizing: wait.recognizing ?? null },
        error, busy, cameras: cameras && { ...cameras, ready: cameras.ready && !cameraReady() ? false : cameras.ready,
          error: cameras.error ?? (cameras.ready && !cameraReady() ? cameraProblem() : null) }, isolation };
    },
    // 停止推進並等在途的一步結束。還在生產的批次留在帳上，下次啟動記成停線
    async stop() {
      stopped = true;
      clearInterval(timer);
      driver.halt();
      await Promise.allSettled([restored, driver.settled(), ...jobs]);
    },
  };
}
