// 正式批次的驅動端（P3-3，主企劃 7.1、7.1.1；CR-08）。不碰 DOM：生產列在 production-bar.js，app.js 把 3D 接到這裡的時鐘。
//
// 批次帳（services/production/store.js）是唯一的真相：每一步做完都重讀一次摺疊後的狀態，瀏覽器不自己記進度。
// 驅動端只做三件事：
//   1. 擁有正式批次的時鐘。草稿預覽用 app.js 自己的 PlaybackClock，重繪、改草稿、Hermes 寫入都碰不到這裡（CR-08）
//   2. 時鐘走到下一道關卡（nextAction 的 tick）就停住，照 nextAction 做：取派工、讀值判定、送報工、停線、完成
//   3. MES 結果未知時照批次帳給的下次可重試時間等，等待中畫面寫原因與第幾次；次數用完就停線
//
// 執行（running）與停線（stopped）時時鐘只跟著關卡走，不能跳時、重設；完成或終止後進入回看，可以跳時，不送任何事件。
import { PlaybackClock } from './playback.js';
import { nextAction } from './production-run.js';
import { judge } from './recognition.js';
import { readingFor } from './scenario-readings.js';

export const LIVE = new Set(['running', 'stopped']);
export const FINAL = new Set(['completed', 'terminated']);
const CALL_TEXT = { get_dispatch: '派工查詢', track_in: '進站確認', track_out: '出站確認', publish_schedule: '派工發布' };
// 結果未知、晚點用同一個 ID 再送就好的回覆；其他拒絕代表這一步現在做不了
const UNKNOWN = new Set(['timeout', 'unavailable', 'unauthorized', 'offline', 'in_flight', 'retry_later', 'bad_response']);

// 中介 /production/* 的用戶端。網路斷了回 { ok: false, code: 'offline' }，不丟例外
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
    status: () => call('GET', '/status'),
    list: () => call('GET', '/runs'),
    get: id => call('GET', `/runs/${id}`),
    create: input => call('POST', '/runs', input),
    event: (id, body) => call('POST', `/runs/${id}/events`, body),
    mes: (id, method, body = {}) => call('POST', `/runs/${id}/mes/${method}`, body),
  };
}

// 機台在關卡前的顯示狀態（stateAt 的 gates）：到了加工起點還沒進站是待辨識或待進站，到了終點還沒出站是待出站
export function gateStatuses(run, state, tick) {
  const out = {}, revision = run.revisions.find(r => r.revision === state.revision);
  for (const op of revision.operations) {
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

// api：productionClient 的形狀。now：毫秒時鐘，跟批次帳比下次可重試時間用。onChange：狀態變了（畫面重畫）
export function createProductionDriver({ api, now = Date.now, onChange = () => {} }) {
  let batch = null;         // { run, events, transactions, state }：批次帳 GET /runs/{id} 的結果
  let clock = new PlaybackClock(0);
  let busy = null;          // 正在做的一步（Promise）；同時只做一步，避免同一道關卡送兩次
  let wait = null;          // { text, until }：等待中的原因，until 之前不再試
  let error = null;         // 上一次失敗的說明（生產列顯示）
  let history = [];
  const dispatchTries = new Map(); // 派工查詢是讀取，次數由瀏覽器自己算
  const changed = () => onChange();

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
      clock = new PlaybackClock(durationOf(run, state));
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

  // 派工查詢：瀏覽器自己算次數，間隔照批次設定
  async function dispatch(op) {
    const tries = (dispatchTries.get(op.id) ?? 0) + 1, { retries, backoffMs } = batch.run.settings.mes;
    wait = { text: waitText('get_dispatch', op, tries), until: 0 };
    changed();
    const reply = await api.mes(id(), 'get_dispatch', { operation_id: op.id });
    if (reply.ok) { dispatchTries.delete(op.id); wait = null; return reply; }
    if (!UNKNOWN.has(reply.code) || tries > retries) return { failed: reply.code === 'timeout' ? 'mes_failed' : 'mes_rejected', reply };
    dispatchTries.set(op.id, tries);
    wait = { text: waitText('get_dispatch', op, tries + 1), until: now() + backoffMs[Math.min(tries, backoffMs.length) - 1] };
    return null;
  }

  const interlock = (tick, operation_id, reason, detail = {}) =>
    post('interlock.raised', { sim_tick: tick, operation_id, reason, ...detail });

  // 做 nextAction 的一步。做完一定重讀批次帳
  async function perform(action) {
    const { kind, tick, operation: op } = action;
    if (kind === 'read') {
      let expected = { code: batch.run.recipeCode, piece: op.piece, date: batch.run.date };
      if (action.attempt === 1) {
        const got = await dispatch(op);
        if (!got) return;
        if (got.failed) return interlock(tick, op.id, got.failed, { code: got.reply.code });
        expected = { ...expected, code: got.recipe_code, piece: got.operation.piece };
      }
      const reading = readingFor({ scenario: batch.run.scenario, operation: op, attempt: action.attempt,
        code: batch.run.recipeCode, date: batch.run.date });
      const { result, reason } = judge(reading, expected, batch.run.settings.thresholds);
      const reply = await recognition({ sim_tick: tick, operation_id: op.id, attempt: action.attempt,
        station: op.station, step: op.step, expected_piece: expected.piece, reading, result, ...(reason && { reason }) });
      if (!reply.ok) error = `辨識紀錄被拒絕：${reply.code}`;
      return;
    }
    if (kind === 'track_in' || kind === 'track_out') {
      const out = await mesWrite(kind, { operation_id: op.id }, op);
      if (out.outcome === 'failed') {
        wait = null;
        await refresh();
        if (status() === 'running') await interlock(tick, op.id, out.reason, { code: out.reply.code });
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
    if (busy || status() !== 'running' || (wait && now() < wait.until)) return;
    const runId = id();
    busy = (async () => {
      for (let guard = 0; guard < 50 && id() === runId && status() === 'running'; guard++) {
        const action = nextAction(batch.run, batch.state);
        if (!action || action.tick > clock.tick) break;
        await perform(action);
        await refresh(runId);
        if (wait && now() < wait.until) break;
      }
    })().catch(e => { error = e.message; }).finally(() => { busy = null; changed(); });
  }

  async function publish() {
    for (let guard = 0; guard < 20; guard++) {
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
    const reply = await post('production.started', { sim_tick: 0 });
    if (!reply.ok) return changed();
    dispatchTries.clear();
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
    get busy() { return Boolean(busy); },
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
        await post('interlock.raised', { sim_tick: batch.state.tick, reason: 'page_reload' });
        await refresh();
      }
    },
    async open(runId) {
      batch = null; wait = null; error = null; busy = null; dispatchTries.clear();
      clock = new PlaybackClock(0);
      await refresh(runId);
      if (batch) clock.seek(FINAL.has(status()) ? clock.durationTicks : batch.state.tick);
    },
    // 套用成功後建新批次（D2）：input 是 newRun 去掉 id、date，另帶 layout、resources、recipeVersion。
    // 前一批還就緒沒開始的話先終止，免得留著一批永遠不開始的批次。發布第 1 版派工，MES 確認後就緒
    // autoStart：三單展示確認套用後不用再按「開始生產」
    async create(input, { autoStart = false } = {}) {
      if (busy) await busy;
      if (status() === 'ready') await post('production.terminated', { sim_tick: 0, reason: 'replaced' });
      error = null;
      const reply = await api.create(input);
      if (!reply.ok) { error = `建立批次失敗：${reply.message ?? reply.code}`; changed(); return null; }
      await this.open(reply.run.id);
      await loadHistory();
      if (await publish() && autoStart) await start();
      return reply.run;
    },
    // 開始生產：只在就緒、第 1 版已確認時；時鐘歸零
    async start() {
      if (status() !== 'ready' || batch.state.published < 1 || busy) return;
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
    // 恢復：先用原 ID 核對所有待確認交易（重整前送出、還沒有結果的），全部確認了才記恢復
    async resume() {
      if (status() !== 'stopped' || busy) return;
      error = null;
      for (const t of batch.transactions.filter(t => t.state !== 'confirmed')) {
        const reply = await api.mes(id(), t.method, { ...retryBody(batch.run, t), manual: true });
        if (!reply.ok) error = `MES 交易 ${t.event_id} 還沒確認：${reply.code}`;
      }
      await refresh();
      if (batch.state.pending.length) return changed();
      const reply = await post('production.resumed', { sim_tick: batch.state.tick });
      if (reply.ok) { wait = null; dispatchTries.clear(); clock.seek(batch.state.tick); clock.play(); }
      await refresh();
    },
    async terminate(reason = 'operator') {
      if (FINAL.has(status()) || !batch || busy) return;
      const reply = await post('production.terminated', { sim_tick: batch.state.tick, reason });
      if (reply.ok) { wait = null; clock.pause(); }
      await refresh();
    },
    // 回看：只有完成或終止的批次能跳時與播放
    seek(tick) { if (FINAL.has(status())) clock.seek(tick); },
    play() { if (FINAL.has(status())) { if (clock.tick >= clock.durationTicks) clock.seek(0); clock.play(); } },
    pause() { if (FINAL.has(status())) clock.pause(); },
    // 測試用：等目前這一步做完
    settled: () => busy ?? Promise.resolve(),
  };
}
