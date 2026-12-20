// 履歷副本的獨立正解（P5-0B，計畫第 6 節）：由本機批次帳、production-board.js 的 pieceHistory 與逐筆事件算出
// get_workpiece_trace 應回的結構。Mail-Agent 的 trace.py 必須算出一樣的結果；不能拿它的輸出反過來當正解。
// replay(requests) 把精簡請求還原成看板吃的 view，用來證明副本資料足夠重算同一份履歷。
import { pieceHistory } from '../src/production-board.js';
import { foldRun } from '../src/production-run.js';

// 截到第 n 筆的看板 view：只看當時已生效的版本，副本沒有 MES 交易明細
export function viewAt(run, events, n = events.length) {
  const prefix = events.slice(0, n);
  const at = { ...run, revisions: run.revisions.filter((r, i) => i === 0 || r.effectiveSeq <= n) };
  return { run: at, events: prefix, transactions: [], state: foldRun(at, prefix) };
}

const reading = v => ({ text: v?.text ?? null, confidence: v?.confidence ?? null });
const mes = e => e && { seq: e.seq, schedule_revision: e.schedule_revision, transaction_id: e.transaction_id };
const STAGE = { done: 'done', stopped: 'isolated_after_track_in', running: 'tracked_in' };

// 一件工件的履歷（契約 $defs/workpiece_trace）
export function workpieceTrace(view, piece) {
  const { run, state, events } = view, visible = run.revisions.filter(r => r.revision <= state.revision);
  const of = (type, id) => events.filter(e => e.type === type && e.operation_id === id);
  return {
    production_run_id: run.id, piece, as_of_seq: state.seq, status: state.status, schedule_revision: state.revision,
    operations: pieceHistory(view, piece).map(h => {
      const reads = of('recognition.completed', h.id), mesIn = of('mes.track_in', h.id)[0], mesOut = of('mes.track_out', h.id)[0];
      const planned = visible.findLast(r => r.operations.some(o => o.id === h.id)).revision;
      return {
        operation_id: h.id, step: h.step, station: h.station, start: h.start, end: h.end, planned_revision: planned,
        cancelled: h.cancelled, cancelled_revision: h.cancelled ? visible.find(r => r.revision > planned).revision : null,
        stage: h.cancelled && !mesIn ? 'cancelled' : STAGE[h.actual] ?? (reads.length ? 'at_gate' : 'planned'),
        recognition_attempts: reads.map(e => ({ seq: e.seq, attempt: e.attempt, schedule_revision: e.schedule_revision,
          result: e.result, reason: e.reason ?? null, datamatrix: reading(e.reading.datamatrix), ocr: reading(e.reading.ocr),
          operator: e.operator ?? null })),
        interventions: of('intervention.recorded', h.id).filter(e => e.action !== 'retry_mes').map(e => ({ seq: e.seq,
          action: e.action, operator: e.operator, note: e.note ?? null, result: e.result ?? null })),
        mes_in: mes(mesIn) ?? null, mes_out: mes(mesOut) ?? null,
      };
    }),
  };
}

// 精簡請求 → { run, events }：表頭與外框補回批號、訂單，版本依生效序號排回
export function replay(requests) {
  const first = requests[0], head = requests.find(r => r.run).run;
  const revisions = requests.flatMap(r => r.revisions ?? []).sort((a, b) => a.revision - b.revision).map(r => ({
    revision: r.revision, effectiveSeq: r.effective_seq, effectiveTick: r.effective_tick, durationTicks: r.duration_ticks,
    isolate: r.isolate,
    operations: r.operations }));
  const run = { id: first.production_run_id, orderId: head.order_id, recipeCode: head.recipe.code, createdAt: head.created_at,
    scenario: head.scenario, revisions };
  const events = requests.flatMap(r => r.events).map(({ reading: read, ...e }) => ({ ...e,
    production_run_id: run.id, order_id: run.orderId,
    ...(read && { reading: { datamatrix: read.datamatrix, ocr: read.ocr, capture: read.capture_id ? { id: read.capture_id } : null } }) }));
  return { run, events };
}
