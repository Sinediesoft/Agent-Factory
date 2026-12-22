// 正式批次的驅動端（P3-3，主企劃 7.1、7.1.1；CR-08）。不碰 DOM：生產列在 production-bar.js，app.js 把 3D 接到這裡的時鐘。
//
// 批次帳（services/production/store.js）是唯一的真相：每一步做完都重讀一次摺疊後的狀態，瀏覽器不自己記進度。
// 驅動端只做三件事：
//   1. 擁有正式批次的時鐘。草稿預覽用 app.js 自己的 PlaybackClock，重繪、改草稿、Hermes 寫入都碰不到這裡（CR-08）
//   2. 時鐘走到下一道關卡（nextAction 的 tick）就停住，照 nextAction 做：取派工、讀值判定、送報工、停線、完成
//   3. MES 結果未知時照批次帳給的下次可重試時間等，等待中畫面寫原因與第幾次；次數用完就停線
// 讀值（P4-3）由 reader 給：瀏覽器是辨識相機截圖送 Vision 服務（vision-capture.js），Node 測試是情境算出來的假讀值。
// 批次開起來時用 prepare 綁辨識相機並試拍（計畫 D7）；相機就緒且第 1 版派工確認後才能開始生產
//
// 執行（running）與停線（stopped）時時鐘只跟著關卡走，不能跳時、重設；完成或終止後進入回看，可以跳時，不送任何事件。
import { ORDERS } from './config.js';
import { factoryConfig } from './factory-layout.js';
import { PlaybackClock } from './playback.js';
import { reschedule } from './reschedule.js';
import { dispositions, isolatedIn, nextAction, routingOf } from './production-run.js';
import { judge } from './recognition.js';
import { injectionsAt, readingFor } from './scenario-readings.js';

export const LIVE = new Set(['running', 'stopped']);
export const FINAL = new Set(['completed', 'terminated']);
const CALL_TEXT = { get_dispatch: '派工查詢', track_in: '進站確認', track_out: '出站確認', publish_schedule: '派工發布' };
// 結果未知、晚點用同一個 ID 再送就好的回覆；其他拒絕代表這一步現在做不了
const UNKNOWN = new Set(['timeout', 'unavailable', 'unauthorized', 'not_final', 'offline', 'in_flight', 'retry_later', 'bad_response']);
// 一次讀值最多等多久：Vision 服務自己 3 秒逾時，再加截圖與上傳。逾時算讀不到，照讀不到重讀，不是 MES 失敗
export const READ_TIMEOUT_MS = 5000;
const UNREAD = Object.freeze({ text: null, confidence: 0 });
const unreadable = detail => ({ datamatrix: UNREAD, ocr: UNREAD, ...detail });

// 沒有影像時的讀值：情境算出來的數字（scenario-readings.js）。Node 測試用，瀏覽器換成截圖辨識
export const scenarioReader = ({ run, operation, attempt, replaced }) =>
  readingFor({ scenario: run.scenario, operation, attempt, code: run.recipeCode, date: run.date, replaced });

// 中介 /production/* 的用戶端。網路斷了回 { ok: false, code: 'offline' }，不丟例外
// 寫入要帶控制權編號，所以瀏覽器給的 fetch 是 src/control.js 包過的
export function productionClient({ base = '/production', fetch: fetchFn = (...args) => fetch(...args) } = {}) {
  const call = async (method, path, body) => {
    try {
      const res = await fetchFn(base + path, { method, body: body && JSON.stringify(body),
        headers: body ? { 'content-type': 'application/json' } : {} });
      try { return { status: res.status, ...(await res.json()) }; } catch { return { status: res.status, ok: false, code: 'bad_response' }; }
    } catch (error) {
      return { status: 0, ok: false, code: 'offline', message: error.message };
    }
  };
  return {
    live: () => call('GET', '/live'),
    command: (action, body) => call('POST', `/commands/${action}`, body),
    status: run => call('GET', `/status${run ? `?run=${encodeURIComponent(run)}` : ''}`),
    sync: body => call('POST', '/sync', body),
    list: () => call('GET', '/runs'),
    get: id => call('GET', `/runs/${id}`),
    verify: input => call('POST', '/plans/verify', input),
    create: input => call('POST', '/runs', input),
    event: (id, body) => call('POST', `/runs/${id}/events`, body),
    mes: (id, method, body = {}) => call('POST', `/runs/${id}/mes/${method}`, body),
  };
}

// 機台在關卡前的顯示狀態（stateAt 的 gates）：到了加工起點還沒進站是待辨識或待進站，到了終點還沒出站是待出站
export function gateStatuses(run, state, tick) {
  const out = {}, revision = run.revisions.find(r => r.revision === state.revision), isolated = isolatedIn(run, state);
  for (const op of revision.operations.filter(o => !isolated.has(o.piece))) {
    const progress = state.operations[op.id];
    if (op.start === tick && !progress.trackIn)
      out[op.station] = progress.recognitions.at(-1)?.result === 'match' ? 'awaiting_track_in' : 'awaiting_recognition';
    else if (op.end === tick && progress.trackIn && !progress.trackOut) out[op.station] = 'awaiting_track_out';
  }
  return out;
}

// 待確認交易用原 event_id 重送時要帶的 body：批次帳照原內容重送，這裡只要說是哪一道
function retryBody(run, transaction) {
  const key = transaction.event_id.slice(run.id.length + 1);
  if (transaction.method === 'publish_schedule') return { revision: Number(key.split(':').at(-1)) };
  return { operation_id: key.replace(/:track_(in|out)$/, '') };
}

// 批次快照的布局（隔離重排用）
const configOf = run => factoryConfig(run.layout, ORDERS[run.orderId], { routing: routingOf(run) });

// api：productionClient 的形狀。now：毫秒時鐘，跟批次帳比下次可重試時間用。onChange：狀態變了（畫面重畫）
// reader({ run, operation, attempt, tick, replaced }) → Promise<Reading>：一次讀值，丟例外或逾時算讀不到
// prepare(run) → Promise<{ ok, error? }>：綁這一批的辨識相機並試拍
// captureHoldMs：伺服器推進時用（server/runner.js）。相機沒就緒或 reader 丟 { hold: true } 代表沒拍到圖：不記辨識，停在關卡再試，
//   超過這個時間記一次停線。null（瀏覽器自己拍）照讀不到處理
// restartReason：接回還在生產的批次時記的停線原因
export function createProductionDriver({ api, now = Date.now, onChange = () => {}, reader = scenarioReader,
  prepare = async () => ({ ok: true }), readTimeoutMs = READ_TIMEOUT_MS, captureHoldMs = null, restartReason = 'page_reload' }) {
  let batch = null;         // { run, events, transactions, state }：批次帳 GET /runs/{id} 的結果
  let clock = new PlaybackClock(0);
  let busy = null;          // 正在做的一步（Promise）；同時只做一步，避免同一道關卡送兩次
  let creating = null;      // 建批次到第 1 版派工確認（Promise）；建批期間生產列的按鈕停用
  let wait = null;          // { text, until }：等待中的原因，until 之前不再試
  let error = null;         // 上一次失敗的說明（生產列顯示）
  let history = [];
  const dispatchTries = new Map(); // 派工查詢是讀取，次數由瀏覽器自己算
  let deliveries = [];      // 情境 duplicate、out_of_order 的額外送出與回覆，只核對不推進
  let isolation = null;     // 最近一次隔離重排：{ piece, revision, computeMs, totalMs, published }（停線面板顯示）
  let cameras = null;       // 這一批的辨識相機：{ runId, ready, error, ms }；ready 是 null 時還在綁
  let preparing = null;     // 綁相機的 Promise（讀值前要等它）
  let rate = null;          // 使用者選的倍率；換批、改版重開時鐘時沿用
  let holdingSince = null;  // 從什麼時候開始因為拍不到圖停在關卡
  let halted = false;       // 服務要關了：做完手上這一步就不再往下
  const changed = () => onChange();
  const newClock = ticks => Object.assign(new PlaybackClock(ticks), rate !== null && { rate });

  const id = () => batch?.run.id;
  const status = () => batch?.state.status ?? null;
  const revisionOf = () => batch.run.revisions.find(r => r.revision === batch.state.revision);

  async function refresh(runId = id()) {
    const reply = await api.get(runId);
    if (!reply.ok) { error = `讀不到批次 ${runId}：${reply.message ?? reply.code}`; return changed(); }
    if (runId !== id() && batch) return; // 讀回來時已經換到別批：舊批的結果只核對，不動畫面
    const { run, events, transactions, state } = reply;
    if (batch?.state.revision !== state.revision || clock.durationTicks !== durationOf(run, state)) {
      const tick = clock.tick;
      clock = newClock(durationOf(run, state));
      clock.seek(Math.max(tick, state.tick));
    }
    const moved = batch?.state.status !== state.status;
    batch = { run, events, transactions, state };
    changed();
    if (moved) loadHistory(); // 歷史選單的狀態跟著換（開始、停線、恢復、完成、終止）
  }
  const durationOf = (run, state) => run.revisions.find(r => r.revision === state.revision).durationTicks;

  async function loadHistory() {
    const reply = await api.list();
    if (reply.ok) history = reply.runs;
    changed();
  }

  // 本機事件。批次帳給 seq；被拒絕時回原因代碼（畫面顯示），不重試
  async function post(type, fields) {
    const runId = id(), reply = await api.event(runId, { event_id: `${runId}:${type}:${batch.state.seq + 1}`,
      production_run_id: runId, order_id: batch.run.orderId, schedule_revision: batch.state.revision, type, ...fields });
    if (!reply.ok) error = `${type} 被拒絕：${reply.message ?? reply.code}`;
    return reply;
  }
  // 辨識的 event_id 是決定性的（production-run.js 的 makeEvent 規則），重送才會被去重
  const recognition = fields => api.event(id(), { event_id: `${id()}:${fields.operation_id}:recognition:${fields.attempt}`,
    production_run_id: id(), order_id: batch.run.orderId, schedule_revision: batch.state.revision, type: 'recognition.completed', ...fields });

  // 綁這一批的辨識相機（D7）。完成或終止的批次只回看，不綁
  function bindCameras() {
    const run = batch.run, began = now();
    cameras = { runId: run.id, ready: null, error: null, ms: null };
    preparing = Promise.resolve().then(() => prepare(run)).catch(e => ({ ok: false, error: e.message })).then(out => {
      if (cameras?.runId !== run.id) return false;
      cameras = { runId: run.id, ready: Boolean(out?.ok), error: out?.ok ? null : out?.error ?? '試拍失敗', ms: now() - began };
      changed();
      return cameras.ready;
    });
    changed();
    return preparing;
  }
  const camerasReady = () => cameras?.runId === id() && cameras.ready === true;

  // 一次讀值：等相機、呼叫 reader，逾時或失敗算讀不到（原因記在讀值裡，看板與履歷看得到）
  async function look(op, attempt, tick) {
    // recognizing 給監控子畫面（P4-4）亮「等結果」的灰燈
    wait = { text: `辨識中 ${op.id}，第 ${attempt} 次`, until: 0, recognizing: { operation_id: op.id, station: op.station, attempt } };
    changed();
    let timer;
    try {
      if (cameras?.runId !== id()) bindCameras();
      if (!await preparing) {
        const why = `辨識相機沒有就緒：${cameras?.error ?? '沒有綁定'}`;
        if (captureHoldMs === null) return unreadable({ error: why });
        cameras = null; // 下一次再綁
        return { held: why };
      }
      const late = new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('讀值逾時'), { timeout: true })), readTimeoutMs); });
      return await Promise.race([reader({ run: batch.run, operation: op, attempt, tick,
        replaced: batch.state.operations[op.id].replaced }), late]);
    } catch (error) {
      if (error.hold && captureHoldMs !== null) return { held: error.message };
      return unreadable(error.timeout ? { timeout: true } : { error: error.message });
    } finally {
      clearTimeout(timer);
      wait = null;
    }
  }

  const waitText = (method, op, attempt) => `等待 MES ${CALL_TEXT[method]}${op ? ` ${op.id}` : ''}，第 ${attempt} 次`;

  // MES 寫入。回 'ok'、'wait'（結果未知，晚點用同一個 ID 再送）或 'failed'（次數用完或被拒，要停線）
  async function mesWrite(method, body, op) {
    const pending = batch.transactions.find(t => t.method === method && t.state !== 'confirmed'
      && retryBody(batch.run, t).operation_id === body.operation_id);
    wait = { text: waitText(method, op, (pending?.attempts ?? 0) + 1), until: 0 };
    changed();
    const reply = await api.mes(id(), method, body);
    if (reply.ok) { wait = null; return { outcome: 'ok', reply }; }
    if (reply.code === 'retries_exhausted') return { outcome: 'failed', reason: 'mes_failed', reply };
    if (UNKNOWN.has(reply.code)) {
      const t = reply.transaction;
      const until = t?.next_retry_at ? Date.parse(t.next_retry_at) : now() + 500;
      if (t?.exhausted) return { outcome: 'failed', reason: 'mes_failed', reply };
      wait = { text: waitText(method, op, (t?.attempts ?? 0) + 1), until };
      return { outcome: 'wait', reply };
    }
    return { outcome: 'failed', reason: 'mes_rejected', reply };
  }

  // 派工查詢：瀏覽器自己算次數，間隔照批次設定。manual 是停線中人工重試：只查一次，不等間隔
  async function dispatch(op, { manual = false } = {}) {
    const tries = (dispatchTries.get(op.id) ?? 0) + 1, { retries, backoffMs } = batch.run.settings.mes;
    wait = { text: waitText('get_dispatch', op, tries), until: 0 };
    changed();
    const reply = await api.mes(id(), 'get_dispatch', { operation_id: op.id });
    if (reply.ok) { dispatchTries.delete(op.id); wait = null; return reply; }
    if (manual) { dispatchTries.set(op.id, tries); wait = null; return { failed: 'mes_failed', reply }; }
    if (!UNKNOWN.has(reply.code) || tries > retries) return { failed: reply.code === 'timeout' ? 'mes_failed' : 'mes_rejected', reply };
    dispatchTries.set(op.id, tries);
    wait = { text: waitText('get_dispatch', op, tries + 1), until: now() + backoffMs[Math.min(tries, backoffMs.length) - 1] };
    return null;
  }

  const interlock = (tick, operation_id, reason, detail = {}) =>
    post('interlock.raised', { sim_tick: tick, operation_id, reason, ...detail });

  // 情境的送出故障（主企劃 11.3）：duplicate 進站確認後用原 ID 再送一次報工與辨識，out_of_order 讀值前先送還不該送的出站。
  // 回覆只記下來核對（批次帳與 MES 依 event_id 去重、依關卡拒絕），不推進
  const faulty = (op, kind) => injectionsAt(batch.run.scenario, op).some(x => x.kind === kind);
  async function probe(kind, op, send) {
    const reply = await send();
    deliveries.push({ kind, operation_id: op.id, ok: reply.ok, code: reply.code ?? null, replayed: Boolean(reply.replayed) });
  }

  // 讀值、判定、記一筆辨識。第 1 次先取派工（派工查詢失敗回 { failed }）；fields 是人工重新辨識時的操作人
  async function read(op, attempt, tick, fields = {}, { manual = false } = {}) {
    let expected = { code: batch.run.recipeCode, piece: op.piece, date: batch.run.date };
    if (attempt === 1) {
      if (faulty(op, 'out_of_order') && !deliveries.some(d => d.kind === 'out_of_order' && d.operation_id === op.id))
        await probe('out_of_order', op, () => api.mes(id(), 'track_out', { operation_id: op.id }));
      const got = await dispatch(op, { manual });
      if (!got || got.failed) return got;
      expected = { ...expected, code: got.recipe_code, piece: got.operation.piece };
    }
    const runId = id(), reading = await look(op, attempt, tick);
    if (id() !== runId) return null; // 讀值期間換到別批：這一筆不記
    if (reading.held) return reading;
    holdingSince = null;
    const { result, reason } = judge(reading, expected, batch.run.settings.thresholds);
    const reply = await recognition({ sim_tick: tick, operation_id: op.id, attempt, station: op.station, step: op.step,
      expected_piece: expected.piece, reading, result, ...(reason && { reason }), ...fields });
    error = reply.ok ? null : `辨識紀錄被拒絕：${reply.message ?? reply.code}`;
    return reply;
  }

  // 拍不到圖：時鐘停在關卡，隔一秒再試；超過 captureHoldMs 記一次停線，相機接回後由人恢復
  function hold(op, tick, why) {
    holdingSince ??= now();
    if (now() - holdingSince >= captureHoldMs) {
      holdingSince = null;
      return post('interlock.raised', { sim_tick: tick, reason: 'capture_lost', detail: why });
    }
    wait = { text: `停在關卡 ${op.id}，等取像程序：${why}`, until: now() + 1000 };
  }

  // 做 nextAction 的一步。做完一定重讀批次帳
  async function perform(action) {
    const { kind, tick, operation: op } = action;
    if (kind === 'read') {
      const got = await read(op, action.attempt, tick);
      if (got?.held) return hold(op, tick, got.held);
      if (got?.failed) return interlock(tick, op.id, got.failed, { call: 'get_dispatch', code: got.reply.code });
      return;
    }
    if (kind === 'track_in' || kind === 'track_out') {
      const out = await mesWrite(kind, { operation_id: op.id }, op);
      if (out.outcome === 'failed') {
        wait = null;
        await refresh();
        if (status() === 'running') await interlock(tick, op.id, out.reason, { call: kind, code: out.reply.code });
      } else if (out.outcome === 'ok' && kind === 'track_in' && faulty(op, 'duplicate')) {
        const last = batch.state.operations[op.id].recognitions.at(-1);
        await probe('duplicate', op, () => api.mes(id(), 'track_in', { operation_id: op.id }));
        if (last) await probe('duplicate', op, () => api.event(id(), last));
      }
      return;
    }
    if (kind === 'interlock') return interlock(tick, op.id, action.reason);
    if (kind === 'complete') {
      await post('production.completed', { sim_tick: tick });
    }
  }

  // 一步接一步做，直到下一道關卡在時鐘前面、要等重試，或批次不在生產中
  function pump() {
    if (halted || busy || status() !== 'running' || (wait && now() < wait.until)) return;
    const runId = id();
    busy = (async () => {
      for (let guard = 0; guard < 50 && !halted && id() === runId && status() === 'running'; guard++) {
        const action = nextAction(batch.run, batch.state);
        if (!action || action.tick > clock.tick) break;
        const { seq } = batch.state;
        await perform(action);
        await refresh(runId);
        if (batch?.state.seq === seq) break; // 這一步沒有入帳：留給下一幀再試，不在這裡空轉
        if (wait && now() < wait.until) break;
      }
    })().catch(e => { error = e.message; }).finally(() => { busy = null; changed(); });
  }

  // 停線中的人工處置：先過停線面板同一個檢查（dispositions），同時只做一件，做完重讀批次帳
  async function intervene(action, form, fn) {
    if (status() !== 'stopped' || busy) return;
    const blocked = dispositions(batch.run, batch.state, form)[action];
    if (blocked) { error = `${action} 不能做：${blocked}`; return changed(); }
    error = null;
    busy = fn().catch(e => { error = e.message; }).then(() => refresh()).finally(() => { busy = null; changed(); });
    changed();
    return busy;
  }
  const record = (action, operator, fields = {}) => post('intervention.recorded',
    { sim_tick: batch.state.tick, operation_id: batch.state.interlock.operation_id ?? null, action, operator, ...fields });

  async function publish() {
    for (let guard = 0; guard < 20 && !halted; guard++) {
      const out = await mesWrite('publish_schedule', { revision: batch.state.revision }, null);
      await refresh();
      if (out.outcome === 'ok') { wait = null; return true; }
      if (out.outcome === 'failed') { wait = null; error = `MES 沒有接受第 ${batch.state.revision} 版派工：${out.reply.code}`; return false; }
      const delay = Math.max(0, wait.until - now());
      await new Promise(resolve => setTimeout(resolve, delay));
    }
    return false;
  }

  async function start() {
    error = null;
    if (!camerasReady()) { error = `辨識相機沒有就緒：${cameras?.error ?? '還在試拍'}`; return changed(); }
    const reply = await post('production.started', { sim_tick: 0 });
    if (!reply.ok) return changed();
    dispatchTries.clear();
    holdingSince = null;
    clock.seek(0);
    clock.play();
    await refresh();
  }

  return {
    get batch() { return batch; },
    get history() { return history; },
    get wait() { return wait; },
    get error() { return error; },
    get clock() { return clock; },
    get busy() { return Boolean(busy || creating); },
    get cameras() { return cameras; },
    // 就緒批次能不能開始：第 1 版派工 MES 已確認、辨識相機已就緒（主企劃 11.5.1「套用至可生產」）
    producible: () => status() === 'ready' && batch.state.published >= 1 && camerasReady(),
    status,
    // 時間軸、重設、試播能不能動（CR-08：所有入口共用這一個檢查）。執行與停線時都不行
    locked: () => LIVE.has(status()),
    // 新布局能不能套用：批次在生產中或停線時不行（就緒的批次會被新批次取代）
    applyBlock: () => status() === 'running' ? `正式批次 ${id()} 生產中，完成或終止後才能套用`
      : status() === 'stopped' ? `正式批次 ${id()} 停線中，恢復完成或終止後才能套用` : null,

    // 開頁時：接回最新的批次。重整前還在生產的批次當成一次停線（D5），要按恢復才繼續
    async restore() {
      const reply = await api.list();
      if (!reply.ok) { error = `連不上生產服務：${reply.message ?? reply.code}`; return changed(); }
      history = reply.runs;
      if (!history.length) return changed();
      await this.open(history[0].id);
      if (status() === 'running') {
        await post('interlock.raised', { sim_tick: batch.state.tick, reason: restartReason });
        await refresh();
      } else if (status() === 'ready' && !batch.state.published) await publish(); // 建批後、派工確認前就中斷了：用同一個 ID 再發布
    },
    // 倍率。瀏覽器回看、正式批次共用一個
    setRate(value) { rate = value; clock.rate = value; },
    // 相機沒綁好時再綁一次
    rebind: () => batch && !FINAL.has(status()) ? bindCameras() : null,
    halt() { halted = true; },
    // 取像頁（capture-page.js）用：等相機綁好；讀回同一批的最新狀態，不重綁
    prepared: async () => Boolean(await preparing),
    reload: () => refresh(),
    async open(runId) {
      batch = null; wait = null; error = null; busy = null; dispatchTries.clear(); deliveries = []; isolation = null;
      cameras = null; preparing = null; holdingSince = null;
      clock = newClock(0);
      await refresh(runId);
      if (batch) clock.seek(FINAL.has(status()) ? clock.durationTicks : batch.state.tick);
      if (batch && !FINAL.has(status())) bindCameras();
    },
    // 套用前請伺服器重算核對，不建批。回 null 可以套用，或不能的原因
    async verify(input) {
      const reply = await api.verify(input);
      if (reply.ok) return null;
      return reply.code === 'offline' ? '連不上生產服務，方案還沒核對，請稍後再按一次' : reply.message ?? reply.code;
    },
    // 套用成功後建新批次（D2）：input 是 plan-approval.js 的 batchInput。
    // 前一批還就緒沒開始的話先終止，免得留著一批永遠不開始的批次。發布第 1 版派工，MES 確認後就緒
    // autoStart：三單展示確認套用後不用再按「開始生產」。onOpen(run)：批次帳給了代號、還沒發布派工就通知
    // （三單展示從這裡開始跟這一批，相機、派工、開始各自記得到時間）
    // 同時只建一批：連按「建立批次」或套用後馬上換情境時，後一次排在前一次發布完之後，再把它當就緒批次終止
    create(input, { autoStart = false, onOpen = () => {} } = {}) {
      const previous = creating;
      const job = (async () => {
        try { await previous; } catch {} // 前一次失敗也輪到這一次
        if (busy) await busy;
        if (batch && input.approval && batch.run.approval?.id === input.approval.id) return batch.run; // 同一個核准連按兩次
        if (status() === 'ready') await post('production.terminated', { sim_tick: 0, reason: 'replaced' });
        error = null;
        const reply = await api.create(input);
        if (!reply.ok) { error = `建立批次失敗：${reply.message ?? reply.code}`; changed(); return null; }
        await this.open(reply.run.id);
        onOpen(reply.run);
        await loadHistory();
        const [published, ready] = await Promise.all([publish(), preparing]);
        if (!ready && captureHoldMs === null) error = `辨識相機沒有就緒：${cameras?.error}`; // 伺服器會自己再綁
        if (published && ready && autoStart) await start();
        return reply.run;
      })().finally(() => { if (creating === job) { creating = null; changed(); } });
      creating = job;
      changed();
      return job;
    },
    // 開始生產：只在就緒、第 1 版已確認時；時鐘歸零
    async start() {
      if (!this.producible() || busy || creating) return;
      await start();
    },
    // 每個畫面幀呼叫：生產中走到下一道關卡就停住並開始做那一步；回看照倍率走；其他時候時鐘不動
    advance(realNow) {
      if (!batch) return 0;
      const s = status();
      if (s === 'running') {
        const action = nextAction(batch.run, batch.state);
        const limit = action?.tick ?? clock.durationTicks;
        if (!clock.playing) clock.play();
        clock.advance(realNow);
        if (clock.tick >= limit) { clock.seek(limit); clock.lastReal = realNow; pump(); }
      } else if (FINAL.has(s)) clock.advance(realNow);
      return clock.tick;
    },
    gates: tick => batch ? gateStatuses(batch.run, batch.state, tick) : {},
    // 停線面板（P3-5）每個按鈕能不能按：production-run.js 的 dispositions，跟批次帳寫入前同一個 check
    dispositions: form => batch ? dispositions(batch.run, batch.state, form) : null,
    get deliveries() { return deliveries; },
    // 人工處置（主企劃 7.1.1）。每一步都記操作人；做完都要按「恢復生產」才繼續，播放鍵解不開停線
    // 重新辨識：停線那一道再讀一次（換件後就讀到正確的工件）。派工查詢失敗的停線用 retryMes
    reread: operator => intervene('reread', { operator }, async () => {
      const op = revisionOf().operations.find(o => o.id === batch.state.interlock.operation_id);
      const got = await read(op, batch.state.operations[op.id].recognitions.length + 1, op.start, { operator }, { manual: true });
      if (got?.failed) error = `MES 派工查詢失敗：${got.reply.code}`;
      if (got?.held) error = got.held;
    }),
    replace: operator => intervene('replace', { operator }, () => record('replace', operator)),
    release: (operator, note) => intervene('release', { operator, note }, () => record('release', operator, { note: note.trim() })),
    // 人工重試 MES：用原 event_id 重送每筆待確認交易；MES 停線那一道若沒有交易（被拒絕或派工查詢失敗）就重送那一個呼叫。
    // 成功只入帳，不恢復
    retryMes: operator => intervene('retry_mes', { operator }, async () => {
      const lock = batch.state.interlock, results = [];
      for (const t of batch.transactions.filter(t => t.state !== 'confirmed')) {
        const reply = await api.mes(id(), t.method, { ...retryBody(batch.run, t), manual: true });
        results.push(reply.ok ? 'ok' : reply.code);
      }
      // 改排的新版 MES 還沒確認（被拒或沒回應）：用同一個 ID 再發布一次
      const { revision, published } = batch.state;
      if (revision > 1 && published < revision && !batch.transactions.some(t => t.method === 'publish_schedule' && t.state !== 'confirmed')) {
        const out = await mesWrite('publish_schedule', { revision, manual: true }, null);
        wait = null;
        results.push(out.outcome === 'ok' ? 'ok' : out.reply.code);
      }
      const op = lock.operation_id && revisionOf().operations.find(o => o.id === lock.operation_id);
      const open = lock.call && op && !batch.transactions.some(t => t.event_id === `${id()}:${op.id}:${lock.call}`);
      if (lock.call === 'get_dispatch' && op && !batch.state.operations[op.id].recognitions.length) {
        const got = await read(op, 1, op.start, { operator }, { manual: true });
        results.push(got?.failed ? got.reply.code : got?.held ? 'capture_lost' : 'ok');
      } else if (open && lock.call !== 'get_dispatch') {
        const reply = await api.mes(id(), lock.call, { operation_id: op.id, manual: true });
        results.push(reply.ok ? 'ok' : reply.code);
      }
      await refresh();
      const failed = results.filter(r => r !== 'ok');
      if (failed.length) error = `MES 重試沒有成功：${failed.join('、')}`;
      await record('retry_mes', operator, { result: failed.length ? failed.join(',') : 'ok' });
    }),
    // 隔離並重排（P3-6，主企劃 7.1.1）：停線那一件人工取出，重跑模擬產生下一版（reschedule.js 檢查快照與實績），
    // 記 schedule.revised，發布給 MES。MES 確認後才能按恢復；任何一步失敗都維持停線，舊版照舊生效
    isolate: operator => intervene('isolate', { operator }, async () => {
      const began = performance.now(), lock = batch.state.interlock;
      const out = batch.run.layout ? reschedule(batch.run, batch.state, configOf(batch.run))
        : { ok: false, message: '批次沒有布局快照' };
      const computeMs = performance.now() - began;
      if (!out.ok) { error = `隔離重排失敗：${out.message}`; return; }
      const piece = out.plan.isolate.at(-1).piece;
      const reply = await post('schedule.revised', { sim_tick: batch.state.tick, plan: out.plan, operator, piece,
        operation_id: lock.operation_id });
      if (!reply.ok) return;
      await refresh();
      const published = await publish();
      isolation = { piece, revision: out.plan.revision, computeMs, totalMs: performance.now() - began, published };
    }),
    get isolation() { return isolation; },
    // 恢復：停線原因排除、待確認交易清零、改排的新版 MES 已確認才記恢復（主企劃 7.1.1）。這裡不替使用者重試 MES
    resume: operator => intervene('resume', { operator }, async () => {
      const reply = await post('production.resumed', { sim_tick: batch.state.tick, operator });
      if (reply.ok) { wait = null; holdingSince = null; dispatchTries.clear(); clock.seek(batch.state.tick); clock.play(); }
    }),
    async terminate(reason = 'operator', { operator, note } = {}) {
      if (FINAL.has(status()) || !batch || busy) return;
      error = null;
      const reply = await post('production.terminated', { sim_tick: batch.state.tick, reason,
        ...(operator && { operator }), ...(note?.trim() && { note: note.trim() }) });
      if (reply.ok) { wait = null; clock.pause(); }
      await refresh();
    },
    // 回看：只有完成或終止的批次能跳時與播放
    seek(tick) { if (FINAL.has(status())) clock.seek(tick); },
    play() { if (FINAL.has(status())) { if (clock.tick >= clock.durationTicks) clock.seek(0); clock.play(); } },
    pause() { if (FINAL.has(status())) clock.pause(); },
    // 開發用（P4-5，11.5.2 兩次切單）：前一批完成後，對它送一筆遲到的辨識（piece 的第一道，帶前一批最後一次的讀值）
    // 與一筆 MES 進站重送，再照接回舊批結果的路徑讀一次（refresh 對別批只核對、不動畫面）。
    // 當批進度變動＝驅動端被帶到舊批（switched）＋當批在這段時間多出的事件裡來自注入的（舊批的事件 ID 或讀值）。
    // 兩個都該是 0；舊批照樣讀得到、事件數不變（oldViewable）
    async injectStale(runId, piece = 'P03') {
      const current = id(), old = await api.get(runId);
      if (!old.ok) return { runId, error: old.code, progressChanges: null, oldViewable: false };
      const op = old.run.revisions[0].operations.filter(o => o.piece === piece).sort((a, b) => a.start - b.start)[0];
      const seen = old.state.operations[op.id].recognitions, last = seen.at(-1);
      const mineBefore = current && await api.get(current);
      const recognitionReply = await api.event(runId, { event_id: `${runId}:${op.id}:recognition:${seen.length + 1}`,
        production_run_id: runId, order_id: old.run.orderId, schedule_revision: old.state.revision, type: 'recognition.completed',
        sim_tick: op.start, operation_id: op.id, attempt: seen.length + 1, station: op.station, step: op.step,
        expected_piece: op.piece, reading: last?.reading ?? null, result: last?.result ?? 'match' });
      const mesReply = await api.mes(runId, 'track_in', { operation_id: op.id });
      await refresh(runId);
      const after = await api.get(runId), mineAfter = current && await api.get(current);
      const staleText = last?.reading?.datamatrix?.text;
      const contaminated = mineAfter?.ok ? mineAfter.events.filter(e => e.seq > (mineBefore?.state.seq ?? 0)
        && (e.event_id.startsWith(`${runId}:`) || (staleText && e.reading?.datamatrix?.text === staleText))).length : 0;
      const switched = id() !== current;
      return { runId, currentRunId: current ?? null, operation_id: op.id,
        recognition: recognitionReply.ok ? 'accepted' : recognitionReply.code,
        mes: mesReply.ok ? (mesReply.replayed ? 'replayed' : 'accepted') : mesReply.code,
        oldViewable: Boolean(after.ok && after.state.seq === old.state.seq && after.state.status === old.state.status),
        switched, contaminated, progressChanges: Number(switched) + contaminated };
    },
    // 測試用：等目前這一步做完
    settled: () => busy ?? Promise.resolve(),
  };
}
