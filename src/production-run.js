// 正式批次（P3-0，主企劃 7.1、7.4、9.4）。純函式，不碰畫面與網路：
//   operationsOf(sim)    時刻表裡每道工序的進站點（加工起點）與出站點（加工終點）
//   foldRun(run, events) 事件依 seq 摺疊成批次狀態。重新整理、回看、歷史批次都用它，不另存一份狀態
//   nextAction(run, state) 批次下一步要做什麼：讀值、送報工、停線或結束。驅動端（P3-3）只負責照做、呼叫 MES、記事件
//
// 事件 ID 是決定性的，重送與重整後補送都用同一個 ID，批次帳與 MES 依它去重：
//   辨識 {批次}:{工序}:recognition:{第幾次}、報工 {批次}:{工序}:track_in|track_out，其餘 {批次}:{種類}:{seq}。
// ID 不含排程版本：改排前送出、改排後才回來的進站不會變成第二筆。
//
// 只算當前批次（訂單＋production_run_id）與當前排程版本的事件；前批、舊版與重複的只計數，供呼叫端核對原交易。

export const DEFAULT_SETTINGS = Object.freeze({
  recognitionRetries: 2, // 無法確認時重讀幾次（最多讀 3 次）
  thresholds: Object.freeze({ datamatrix: 0.8, ocr: 0.7 }),
  mes: Object.freeze({ timeoutMs: 3000, retries: 3, backoffMs: Object.freeze([500, 1000, 2000]) }),
});

export const operationId = (piece, step, index) => `${piece}-${step}-${String(index).padStart(2, '0')}`;

// type Operation = { id, piece, step, index, station, start, end }；index 是配方第幾道，從 1 起算
export function operationsOf(sim) {
  const route = sim.config.recipe.route.map(s => s.id);
  const ends = new Map(sim.events.filter(e => e.type === 'process_completed').map(e => [`${e.piece}:${e.step}`, e.tick]));
  return sim.events.filter(e => e.type === 'process_started').map(e => {
    const index = route.indexOf(e.step) + 1;
    return { id: operationId(e.piece, e.step, index), piece: e.piece, step: e.step, index, station: e.machine,
      start: e.tick, end: ends.get(`${e.piece}:${e.step}`) };
  });
}

// type Run = { id, orderId, recipeCode, date, scenario, settings, revisions: Revision[] }
// type Revision = { revision, operations, durationTicks }；最後一版是當前版本
export function newRun({ id, orderId, date, sim, scenario, settings = DEFAULT_SETTINGS }) {
  return { id, orderId, recipeCode: sim.config.recipe.code, date, scenario, settings,
    revisions: [{ revision: 1, operations: operationsOf(sim), durationTicks: sim.durationTicks }] };
}
const current = run => run.revisions.at(-1);

const NATURAL_KEY = {
  'recognition.completed': e => `${e.operation_id}:recognition:${e.attempt}`,
  'mes.track_in': e => `${e.operation_id}:track_in`,
  'mes.track_out': e => `${e.operation_id}:track_out`,
};
// fields 至少要有 sim_tick；工序事件另帶 operation_id（辨識再帶 attempt）
export function makeEvent(run, seq, type, fields, now = new Date()) {
  const key = NATURAL_KEY[type]?.(fields) ?? `${type}:${seq}`;
  return { event_id: `${run.id}:${key}`, production_run_id: run.id, order_id: run.orderId,
    schedule_revision: current(run).revision, seq, type, occurred_at: now.toISOString(), ...fields };
}

// 'current' | 'other_batch' | 'other_revision'
export function belongs(run, event) {
  if (event.order_id !== run.orderId || event.production_run_id !== run.id) return 'other_batch';
  return event.schedule_revision === current(run).revision ? 'current' : 'other_revision';
}

const RESULTS = ['match', 'mismatch', 'unreadable', 'low_confidence'];
const FINAL = new Set(['completed', 'terminated']);
const RECOGNITION_STOP = new Set(['mismatch', 'unconfirmed']);

// 停線原因排除了沒：辨識造成的停線要等該工序最後一次辨識一致（換件或重新辨識）
function causeCleared(state) {
  const { interlock } = state;
  if (!RECOGNITION_STOP.has(interlock.reason)) return true;
  return state.operations[interlock.operation_id]?.recognitions.at(-1)?.result === 'match';
}
const whileRunning = (run, state) => state.status === 'running' ? null : 'not_running';
// 每種事件在什麼狀態下合法（主企劃 7.1、7.1.1）
const RULES = {
  'production.started': (run, state) => state.status === 'ready' ? null : 'not_ready',
  'recognition.completed': (run, state) => ['running', 'stopped'].includes(state.status) ? null : 'not_running', // 停線中可重新辨識
  'mes.track_in': whileRunning,
  'mes.track_out': whileRunning,
  'interlock.raised': whileRunning,
  'production.resumed': (run, state) => state.status !== 'stopped' ? 'not_stopped' : causeCleared(state) ? null : 'cause_unresolved',
  'production.terminated': () => null,
  'production.completed': (run, state) => whileRunning(run, state) ?? (openGates(run, state).length ? 'gates_open' : null),
};
// 這筆事件能不能接在 state 後面：合法回 null，否則回原因代碼。
// 批次帳寫入前用它拒絕；foldRun 重播遇到不合法的事件就停在那裡並回報 fault，不往下推進。
export function check(run, state, event) {
  const rule = RULES[event.type];
  if (!rule) return 'unknown_type';
  if (FINAL.has(state.status)) return 'final';
  return rule(run, state, event);
}

function apply(state, event) {
  state.tick = Math.max(state.tick, event.sim_tick);
  const op = state.operations[event.operation_id];
  if (event.type === 'production.started') state.status = 'running';
  else if (event.type === 'recognition.completed') op.recognitions.push(event);
  else if (event.type === 'mes.track_in') op.trackIn = true;
  else if (event.type === 'mes.track_out') op.trackOut = true;
  else if (event.type === 'interlock.raised') { state.status = 'stopped'; state.interlock = event; }
  else if (event.type === 'production.resumed') { state.status = 'running'; state.interlock = null; }
  else if (event.type === 'production.terminated') state.status = 'terminated';
  else if (event.type === 'production.completed') state.status = 'completed';
}

// 回 { status, tick, operations, interlock, done, counts, ignored, fault }
//   status：ready 還沒開始、running、stopped 停線中、completed、terminated（後兩者是終態）
//   operations[id] = { recognitions: 事件（依 seq）, trackIn, trackOut }
//   done：最後一道出站成功的工件（主企劃 7.1 第 4 點）
//   fault：第一筆不合法的事件 { event_id, seq, reason }；有 fault 時狀態停在它之前，nextAction 回 null
export function foldRun(run, events) {
  const ignored = { duplicate: 0, other_batch: 0, other_revision: 0 }, unique = new Map();
  for (const event of events) {
    const where = belongs(run, event);
    if (where !== 'current') ignored[where]++;
    else if (unique.has(event.event_id)) ignored.duplicate++;
    else unique.set(event.event_id, event);
  }
  const { operations: plan } = current(run);
  const operations = Object.fromEntries(plan.map(op => [op.id, { recognitions: [], trackIn: false, trackOut: false }]));
  const state = { status: 'ready', tick: 0, operations, interlock: null, fault: null };
  for (const event of [...unique.values()].sort((a, b) => a.seq - b.seq)) {
    if (event.operation_id !== undefined && !operations[event.operation_id])
      throw new Error(`${event.event_id}：這一版排程沒有工序 ${event.operation_id}`);
    const reason = check(run, state, event);
    if (reason) { state.fault = { event_id: event.event_id, seq: event.seq, reason }; break; }
    apply(state, event);
  }
  const last = new Map();
  for (const op of plan) if (!(last.get(op.piece)?.index > op.index)) last.set(op.piece, op);
  const done = [...last.values()].filter(op => operations[op.id].trackOut).map(op => op.piece).sort();
  const all = Object.values(operations), recognitions = all.flatMap(op => op.recognitions);
  const counts = {
    recognition: Object.fromEntries(RESULTS.map(r => [r, recognitions.filter(e => e.result === r).length])),
    trackIn: all.filter(op => op.trackIn).length, trackOut: all.filter(op => op.trackOut).length,
  };
  const { status, tick, interlock, fault } = state;
  return { status, tick, operations, interlock, done, counts, ignored, fault };
}

// 每道工序兩道關卡：加工起點進站、加工終點出站。同一 tick 先出站再進站。
function openGates(run, state) {
  const gates = current(run).operations.flatMap(op => [
    { tick: op.start, kind: 'track_in', operation: op }, { tick: op.end, kind: 'track_out', operation: op }]);
  const passed = g => state.operations[g.operation.id][g.kind === 'track_in' ? 'trackIn' : 'trackOut'];
  return gates.filter(g => !passed(g))
    .sort((a, b) => a.tick - b.tick || (a.kind === 'track_out' ? -1 : 1) - (b.kind === 'track_out' ? -1 : 1)
      || a.operation.id.localeCompare(b.operation.id));
}

// 下一步。tick 是要做這一步的模擬時刻：時鐘先走到這裡、停住，做完才往下。不在生產中時回 null。
//   { kind: 'read', tick, operation, attempt }        取派工、擷取讀值、判定，記一筆辨識
//   { kind: 'track_in' | 'track_out', tick, operation } 送報工，MES 確認後記事件
//   { kind: 'interlock', tick, operation, reason }     停線：reason 'mismatch' 確認錯件、'unconfirmed' 重讀耗盡
//   { kind: 'complete', tick }                        全部出站後，時鐘走到時刻表結束（工件入庫）再記完成
// 同一 tick 有多道關卡時，先讀完全部要進站的工序，都一致才送報工；有一道異常就停線，其餘報工不送（主企劃 7.1 第 3 點）。
export function nextAction(run, state) {
  if (state.status !== 'running' || state.fault) return null;
  const open = openGates(run, state);
  if (!open.length) return { kind: 'complete', tick: current(run).durationTicks };
  const tick = open[0].tick, here = open.filter(g => g.tick === tick);
  for (const { operation } of here.filter(g => g.kind === 'track_in')) {
    const seen = state.operations[operation.id].recognitions, last = seen.at(-1)?.result;
    if (last === 'match') continue;
    if (last === 'mismatch') return { kind: 'interlock', tick, operation, reason: 'mismatch' };
    if (seen.length > run.settings.recognitionRetries) return { kind: 'interlock', tick, operation, reason: 'unconfirmed' };
    return { kind: 'read', tick, operation, attempt: seen.length + 1 };
  }
  const { kind, operation } = here[0];
  return { kind, tick, operation };
}
