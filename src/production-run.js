// @ts-check
// 正式批次（P3-0，主企劃 7.1、7.4、9.4）。純函式，不碰畫面與網路：
//   operationsOf(sim)    時刻表裡每道工序的進站點（加工起點）與出站點（加工終點）
//   foldRun(run, events) 事件依 seq 摺疊成批次狀態。重新整理、回看、歷史批次都用它，不另存一份狀態
//   nextAction(run, state) 批次下一步要做什麼：讀值、送報工、停線或結束。驅動端（P3-3）只負責照做、呼叫 MES、記事件
//
// 事件 ID 由 domain/event-ids.js 統一建立，批次帳與 MES 依它去重。
// 派工 ID 含版號，進出站 ID 跨改排保持不變。
//
// 只算當前批次（訂單＋production_run_id）的事件，而且事件帶的排程版本要是它入帳當時生效的那一版；
// 前批、舊版與重複的只計數，供呼叫端核對原交易。改排前合法入帳的實績在改排後照算（CR-01）。

import { recognitionId, scheduleId, sequenceId, trackingId } from './domain/event-ids.js';
import { ROUTING } from './config.js';

export const DEFAULT_SETTINGS = Object.freeze({
  recognitionRetries: 2, // 無法確認時重讀幾次（最多讀 3 次）
  thresholds: Object.freeze({ datamatrix: 0.8, ocr: 0.7 }),
  mes: Object.freeze({ timeoutMs: 3000, retries: 3, backoffMs: Object.freeze([500, 1000, 2000]) }),
});

export const operationId = (piece, step, index) => `${piece}-${step}-${String(index).padStart(2, '0')}`;

/** @returns {import('./contracts/production.js').Operation[]} */
export function operationsOf(sim) {
  const route = sim.config.recipe.route.map(s => s.id);
  const ends = new Map(sim.events.filter(e => e.type === 'process_completed').map(e => [`${e.piece}:${e.step}`, e.tick]));
  return sim.events.filter(e => e.type === 'process_started').map(e => {
    const index = route.indexOf(e.step) + 1;
    return { id: operationId(e.piece, e.step, index), piece: e.piece, step: e.step, index, station: e.machine,
      start: e.tick, end: ends.get(`${e.piece}:${e.step}`) };
  });
}

// Run 與 Revision 的欄位見 src/contracts/production.js。routingVersion 是建批時的路由版本，
// P7-1 以前的批次沒有這一欄，重播用 routingOf
/**
 * @param {{ id: string, orderId: string, date: string, sim: any, scenario: import('./contracts/production.js').Scenario,
 *   settings?: import('./contracts/production.js').RunSettings }} input
 * @returns {import('./contracts/production.js').Run}
 */
export function newRun({ id, orderId, date, sim, scenario, settings = DEFAULT_SETTINGS }) {
  return { id, orderId, recipeCode: sim.config.recipe.code, date, scenario, settings, routingVersion: sim.config.routingVersion,
    revisions: [{ revision: 1, effectiveSeq: 1, effectiveTick: 0, operations: operationsOf(sim), durationTicks: sim.durationTicks, isolate: [] }] };
}
export const routingOf = run => run.routingVersion ?? ROUTING.shipped;
const current = run => run.revisions.at(-1);
// 第 seq 筆事件入帳時生效的版本
const effectiveAt = (run, seq) => run.revisions.findLast((r, i) => i === 0 || r.effectiveSeq <= seq);
// 摺疊到 state 為止生效的版本：關卡、工序與結束 tick 都看它
const inEffect = (run, state) => run.revisions.find(r => r.revision === state.revision);
// 生效版本裡隔離的工件：它的關卡不再開（取消的工序不派發，已進站還沒出站的那道也不送出站）
export const isolatedIn = (run, state) => new Set((inEffect(run, state).isolate ?? []).map(x => x.piece));
// 工序屬於哪件：隔離後取消的工序不在新版裡，從各版找
const pieceOf = (run, id) => run.revisions.flatMap(r => r.operations).find(o => o.id === id)?.piece;

const NATURAL_ID = {
  'recognition.completed': (id, e) => recognitionId(id, e.operation_id, e.attempt),
  'mes.track_in': (id, e) => trackingId(id, e.operation_id, 'track_in'),
  'mes.track_out': (id, e) => trackingId(id, e.operation_id, 'track_out'),
  'schedule.published': (id, e) => scheduleId(id, e.schedule_revision),
};
// fields 至少要有 sim_tick；工序事件另帶 operation_id（辨識再帶 attempt）
export function makeEvent(run, seq, type, fields, now = new Date()) {
  const event_id = NATURAL_ID[type]?.(run.id, fields) ?? sequenceId(run.id, type, seq);
  return { event_id, production_run_id: run.id, order_id: run.orderId,
    schedule_revision: current(run).revision, seq, type, occurred_at: now.toISOString(), ...fields };
}

// 'current' | 'other_batch' | 'other_revision'
export function belongs(run, event) {
  if (event.order_id !== run.orderId || event.production_run_id !== run.id) return 'other_batch';
  return event.schedule_revision === effectiveAt(run, event.seq).revision ? 'current' : 'other_revision';
}

const RESULTS = ['match', 'mismatch', 'unreadable', 'low_confidence'];
// 批次狀態：生產中或停線是 LIVE，完成或終止是 FINAL（終態）
/** @type {ReadonlySet<string>} */
export const LIVE = new Set(['running', 'stopped']);
/** @type {ReadonlySet<string>} */
export const FINAL = new Set(['completed', 'terminated']);
const RECOGNITION_STOP = new Set(['mismatch', 'unconfirmed']);
export const MES_STOP = new Set(['mes_failed', 'mes_rejected']);

// 這道工序可以送進站了沒：最後一次辨識一致，或停線中人工放行過、之後沒有讀到錯件（主企劃 7.1 第 2 點）
const cleared = progress => {
  const last = progress.recognitions.at(-1)?.result;
  return last === 'match' || (progress.release !== null && last !== 'mismatch');
};
// MES 停線的那一道關卡過了沒。interlock.call 是失敗的呼叫：派工查詢失敗時那道還沒有辨識，查到後的第一次辨識就是證據
const MES_GATE = { get_dispatch: p => p.recognitions.length > 0, track_in: p => p.trackIn, track_out: p => p.trackOut };

// 停線原因排除了沒（主企劃 7.1.1）：
//   隔離了停線那一件（P3-6）：不管原因都算排除，那件的關卡不再開
//   錯件、重讀耗盡：該工序最後一次辨識一致（換件或重新辨識），或重讀耗盡後人工放行
//   MES 失敗：失敗的那一道關卡在停線中重試成功、入了帳。MES 遲到的成功只入帳，不自動恢復
//   P3-5 前的 MES 停線沒記 call，照舊只看待確認交易
function causeCleared(run, state) {
  const { interlock } = state, op = interlock.operation_id, progress = state.operations[op];
  if (op && isolatedIn(run, state).has(pieceOf(run, op))) return true;
  if (MES_STOP.has(interlock.reason)) return !interlock.call || MES_GATE[interlock.call](progress);
  if (!RECOGNITION_STOP.has(interlock.reason)) return true;
  return cleared(progress);
}
// 改排發布的新版要 MES 確認才能恢復（CR-01）。第 1 版由驅動端在開始生產前確認
const unpublished = state => state.revision > 1 && state.published < state.revision;
// MES 報工平常只在生產中；停線中只收 MES 停線那一道、那一種呼叫的重試（人工重試 MES）
const mesWrite = (run, state, event) => state.status === 'running' ? null
  : state.status === 'stopped' && MES_STOP.has(state.interlock.reason) && state.interlock.operation_id === event.operation_id
    && state.interlock.call === event.type.slice('mes.'.length) ? null : 'not_running';

// 人工處置（intervention.recorded，主企劃 7.1.1、7.4）：只在停線中，操作人必填，只對停線的那一道
//   replace 換件：錯件或重讀耗盡時，把機台裡的工件換成派工的那一件，之後要重新辨識一致
//   release 人工放行：只在重讀耗盡（不是錯件、不是 MES 失敗），要有理由、讀過至少一次（派工已確認）、最後一次不是錯件；
//     只對這一批這一道一次，進站時隨報工送給 MES，原讀值照樣保留
//   retry_mes 人工重試 MES：只是紀錄（重試本身是 MES 交易），留下操作人與結果
const INTERVENTIONS = {
  replace: (state, progress) => !RECOGNITION_STOP.has(state.interlock.reason) ? 'not_allowed' : progress.replaced ? 'repeat' : null,
  release: (state, progress, event) => state.interlock.reason !== 'unconfirmed' ? 'release_forbidden'
    : progress.release ? 'repeat' : !progress.recognitions.length ? 'not_read'
    : progress.recognitions.at(-1).result === 'mismatch' ? 'release_forbidden' : !event.note?.trim() ? 'note_required' : null,
  retry_mes: () => null,
};
function interventionProblem(run, state, event) {
  if (state.status !== 'stopped') return 'not_stopped';
  const rule = INTERVENTIONS[event.action];
  if (!rule) return 'unknown_action';
  if (!event.operator?.trim()) return 'operator_required';
  if (event.action === 'retry_mes') return null;
  if (event.operation_id !== state.interlock.operation_id) return 'not_allowed';
  if (isolatedIn(run, state).has(pieceOf(run, event.operation_id))) return 'isolated';
  return rule(state, state.operations[event.operation_id], event);
}
const whileRunning = (run, state) => state.status === 'running' ? null : 'not_running';
// 現在卡在哪個 tick 的關卡：還沒過的關卡裡最早的；全部過了是 null
const gateTick = (run, state) => openGates(run, state)[0]?.tick ?? null;
const planned = (run, state, id) => inEffect(run, state).operations.find(op => op.id === id);

// 關卡事件（辨識、進站、出站）：工序在這一版、站點相符、關卡就是現在這一道、前面該做的都做了
function gateProblem(run, state, event) {
  const op = planned(run, state, event.operation_id);
  if (!op) return 'unknown_operation';
  const progress = state.operations[op.id];
  if (event.station !== op.station) return 'wrong_station';
  const out = event.type === 'mes.track_out';
  if (out ? progress.trackOut : progress.trackIn) return 'repeat';
  if (out && !progress.trackIn) return 'not_tracked_in';
  const tick = out ? op.end : op.start;
  if (event.sim_tick !== tick || gateTick(run, state) !== tick) return 'not_at_gate';
  if (event.type === 'recognition.completed')
    return event.attempt === progress.recognitions.length + 1 ? null : 'wrong_attempt';
  if (out) return null;
  // 進站：自己這道辨識一致（或人工放行），而且同一 tick 其他還沒進站的工序也都讀完且一致（主企劃 7.1 第 3 點）
  const matched = id => cleared(state.operations[id]);
  if (!matched(op.id)) return 'not_matched';
  const sameTick = inEffect(run, state).operations.filter(o => o.start === tick && !state.operations[o.id].trackIn);
  return sameTick.every(o => matched(o.id)) ? null : 'gate_unconfirmed';
}
// 其他事件：時鐘不倒退，也不跨過還沒過的關卡
function timeProblem(run, state, event) {
  if (event.sim_tick < state.tick) return 'time_backwards';
  return event.sim_tick > (gateTick(run, state) ?? inEffect(run, state).durationTicks) ? 'past_gate' : null;
}
// 改排：只在停線中、停線的那個 tick 發布，版本接續；已報工的工序在新版必須原樣保留（隔離件除外），
// 進行中的保留站點與起點（主企劃 7.1.1：已完成實績不變，進行中的工序保留進度）
function revisionProblem(run, state, event) {
  if (state.status !== 'stopped') return 'not_stopped';
  if (event.sim_tick !== state.tick) return 'not_at_stop';
  const next = run.revisions.find(r => r.revision === event.revision);
  if (event.revision !== state.revision + 1 || next?.effectiveSeq !== event.seq || next.effectiveTick !== event.sim_tick)
    return 'revision_mismatch';
  const isolated = new Set((next.isolate ?? []).map(x => x.piece));
  const kept = new Map(next.operations.map(op => [op.id, op]));
  for (const op of inEffect(run, state).operations) {
    const { trackIn, trackOut } = state.operations[op.id], now = kept.get(op.id);
    if (!trackIn || isolated.has(op.piece)) continue;
    if (!now || now.station !== op.station || now.start !== op.start || (trackOut && now.end !== op.end)) return 'history_changed';
  }
  return null;
}
const GATE_EVENTS = new Set(['recognition.completed', 'mes.track_in', 'mes.track_out']);
// 還有結果未知的 MES 交易時不能恢復、完成或發布新版（CR-05）。state.pending 由批次帳給，重播時是空的
const SETTLES = new Set(['production.resumed', 'production.completed', 'schedule.revised']);
const pendingProblem = (state, event) => SETTLES.has(event.type) && state.pending.length ? 'mes_pending' : null;
// MES 確認這一版派工：只確認生效中的版本，每版一次
const publishProblem = (run, state, event) => event.schedule_revision !== state.revision ? 'revision_mismatch'
  : state.published >= event.schedule_revision ? 'repeat' : null;

// 每種事件在什麼狀態下合法（主企劃 7.1、7.1.1）
const RULES = {
  'production.started': (run, state) => state.status === 'ready' ? null : 'not_ready',
  'recognition.completed': (run, state) => ['running', 'stopped'].includes(state.status) ? null : 'not_running', // 停線中可重新辨識
  'mes.track_in': mesWrite,
  'mes.track_out': mesWrite,
  'interlock.raised': whileRunning,
  'intervention.recorded': interventionProblem,
  'production.resumed': (run, state) => state.status !== 'stopped' ? 'not_stopped' : !causeCleared(run, state) ? 'cause_unresolved'
    : unpublished(state) ? 'unpublished' : null,
  'schedule.revised': revisionProblem,
  'schedule.published': publishProblem,
  'production.terminated': () => null,
  'production.completed': (run, state, event) => whileRunning(run, state) ?? (openGates(run, state).length ? 'gates_open'
    : event.sim_tick === inEffect(run, state).durationTicks ? null : 'not_at_end'),
};
// seq 由批次帳依寫入順序連號給，從 1 起：跳號表示少了一筆，重號表示兩筆搶同一個位置
const seqProblem = (state, event) => event.seq === state.seq + 1 ? null : event.seq > state.seq + 1 ? 'missing_seq' : 'seq_taken';

// 這筆事件能不能接在 state 後面：合法回 null，否則回原因代碼。
// 批次帳寫入前用它拒絕；foldRun 重播遇到不合法的事件就停在那裡並回報 fault，不往下推進。
export function check(run, state, event) {
  const seq = seqProblem(state, event);
  if (seq) return seq;
  const rule = RULES[event.type];
  if (!rule) return 'unknown_type';
  if (FINAL.has(state.status)) return 'final';
  return rule(run, state, event) ?? pendingProblem(state, event)
    ?? (GATE_EVENTS.has(event.type) ? gateProblem : timeProblem)(run, state, event);
}

function apply(state, event) {
  state.seq = event.seq;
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
  else if (event.type === 'schedule.revised') state.revision = event.revision;
  else if (event.type === 'schedule.published') state.published = event.schedule_revision;
  else if (event.type === 'intervention.recorded' && event.action === 'replace') op.replaced = true;
  else if (event.type === 'intervention.recorded' && event.action === 'release') op.release = event;
}

// 回 { status, tick, seq, operations, interlock, done, counts, ignored, fault, published, pending }；seq 是最後一筆入帳事件的序號
//   status：ready 還沒開始、running、stopped 停線中、completed、terminated（後兩者是終態）
//   operations[id] = { recognitions: 事件（依 seq）, trackIn, trackOut, replaced: 換過件, release: 人工放行的事件或 null }
//   revision：摺疊到最後生效的排程版本；operations 含各版出現過的工序（ID 改排不換），關卡只看生效版本
//   done：配方最後一道出站成功的工件（主企劃 7.1 第 4 點）；isolated：隔離的工件
//   fault：第一筆不合法的事件 { event_id, seq, reason }；有 fault 時狀態停在它之前，nextAction 回 null
//   published：MES 已確認的最新派工版本（0 是還沒確認）
//   pending：批次帳裡結果未知的 MES 交易（呼叫端傳入），只影響下一筆事件的 check，不影響重播
/**
 * @param {import('./contracts/production.js').Run} run @param {import('./contracts/production.js').ProductionEvent[]} events
 * @param {{ pending?: object[] }} [options]
 * @returns {import('./contracts/production.js').BatchState}
 */
export function foldRun(run, events, { pending = [] } = {}) {
  const ignored = { duplicate: 0, other_batch: 0, other_revision: 0 }, unique = new Map();
  for (const event of events) {
    if (belongs(run, event) === 'other_batch') { ignored.other_batch++; continue; }
    const seen = unique.get(event.event_id);
    if (seen) ignored.duplicate++;
    if (!seen || event.seq < seen.seq) unique.set(event.event_id, event);
  }
  const every = run.revisions.flatMap(r => r.operations);
  const operations = Object.fromEntries(every.map(op => [op.id, { recognitions: [], trackIn: false, trackOut: false, replaced: false, release: null }]));
  const state = { status: /** @type {import('./contracts/production.js').RunStatus} */ ('ready'), tick: 0, seq: 0, revision: run.revisions[0].revision, published: 0, operations,
    interlock: null, fault: null, pending: [] };
  const ordered = [...unique.values()].sort((a, b) => a.seq - b.seq || a.event_id.localeCompare(b.event_id));
  for (const event of ordered) {
    // 舊版排程的事件佔著 seq，但不推進，只計數供核對原交易
    const stale = belongs(run, event) === 'other_revision';
    const reason = stale ? seqProblem(state, event) : check(run, state, event);
    if (reason) { state.fault = { event_id: event.event_id, seq: event.seq, reason }; break; }
    if (stale) { state.seq = event.seq; ignored.other_revision++; }
    else apply(state, event);
  }
  // 完工看配方的最後一道（第 1 版排了全部工序），不看改排後剩下的路線：隔離件的路線變短也不算完工
  const isolated = (inEffect(run, state).isolate ?? []).map(x => x.piece).sort(), last = new Map();
  for (const op of run.revisions[0].operations) if (!(last.get(op.piece)?.index > op.index)) last.set(op.piece, op);
  const done = [...last.values()].filter(op => operations[op.id].trackOut).map(op => op.piece).sort();
  const all = Object.values(operations), recognitions = all.flatMap(op => op.recognitions);
  const counts = {
    recognition: Object.fromEntries(RESULTS.map(r => [r, recognitions.filter(e => e.result === r).length])),
    trackIn: all.filter(op => op.trackIn).length, trackOut: all.filter(op => op.trackOut).length,
  };
  const { status, tick, seq, revision, published, interlock, fault } = state;
  return { status, tick, seq, revision, published, operations, interlock, done, isolated, counts, ignored, fault, pending };
}

// 每道工序兩道關卡：加工起點進站、加工終點出站。同一 tick 先出站再進站。
function openGates(run, state) {
  const isolated = isolatedIn(run, state);
  const gates = inEffect(run, state).operations.filter(op => !isolated.has(op.piece)).flatMap(op => [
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
  if (!open.length) return { kind: 'complete', tick: inEffect(run, state).durationTicks };
  const tick = open[0].tick, here = open.filter(g => g.tick === tick);
  for (const { operation } of here.filter(g => g.kind === 'track_in')) {
    const progress = state.operations[operation.id], seen = progress.recognitions, last = seen.at(-1)?.result;
    if (cleared(progress)) continue;
    if (last === 'mismatch') return { kind: 'interlock', tick, operation, reason: 'mismatch' };
    if (seen.length > run.settings.recognitionRetries) return { kind: 'interlock', tick, operation, reason: 'unconfirmed' };
    return { kind: 'read', tick, operation, attempt: seen.length + 1 };
  }
  const { kind, operation } = here[0];
  return { kind, tick, operation };
}

// 隔離並重排（P3-6）能不能開始：停線那一道有工件、那件還沒隔離、上一次改排已經 MES 確認、沒有待確認交易。
// 通過後驅動端重跑模擬產生新版（reschedule.js），新版本身再由 schedule.revised 的 check 把關
function isolateProblem(run, state, operator) {
  const id = state.interlock.operation_id;
  if (id && isolatedIn(run, state).has(pieceOf(run, id))) return 'isolated';
  if (!id || !planned(run, state, id)) return 'no_piece';
  if (!operator.trim()) return 'operator_required';
  if (unpublished(state)) return 'unpublished';
  return state.pending.length ? 'mes_pending' : null;
}

// 停線面板的按鈕（P3-5）：每種處置現在能不能做，回 { action: null | 原因代碼 }。跟批次帳寫入前同一個 check，
// 按鈕與入口同一套規則。operator、note 是面板上填的；reread 是重新辨識（重讀耗盡或錯件時），
// retry_mes 是 MES 停線、還有待確認交易或改排的新版還沒確認時。resume 的 mes_pending 由 state.pending 判斷（批次帳給）
export function dispositions(run, state, { operator = '', note = '' } = {}) {
  if (state.status !== 'stopped' || state.fault) return null;
  const lock = state.interlock, op = lock.operation_id && planned(run, state, lock.operation_id);
  const at = { seq: state.seq + 1, sim_tick: state.tick, operation_id: lock.operation_id ?? null, operator };
  const intervene = (action, extra = {}) => check(run, state, { ...at, type: 'intervention.recorded', action, ...extra });
  const attempt = op ? state.operations[op.id].recognitions.length + 1 : 0;
  return {
    // 停線那一件隔離後（P3-6），那一道可能已不在新版裡
    reread: !RECOGNITION_STOP.has(lock.reason) ? 'not_allowed' : isolatedIn(run, state).has(pieceOf(run, lock.operation_id)) ? 'isolated'
      : !operator.trim() ? 'operator_required'
      : check(run, state, { ...at, type: 'recognition.completed', station: op.station, sim_tick: op.start, attempt }),
    replace: intervene('replace'),
    release: intervene('release', { note }),
    retry_mes: MES_STOP.has(lock.reason) || state.pending.length || unpublished(state) ? intervene('retry_mes') : 'not_allowed',
    isolate: isolateProblem(run, state, operator),
    resume: check(run, state, { ...at, type: 'production.resumed' }),
    terminate: null,
  };
}
