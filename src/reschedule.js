// 隔離並重排（P3-6，主企劃 7.1.1；計畫 D4、CR-01）。純函式，不碰畫面與網路。
//
// 停線時把停線那一道的工件隔離，從停線時刻接續重排：用同一份輸入從頭重跑模擬，在停線 tick 插入隔離。
// 模擬是決定性的，所以停線前的事件、派出的任務、開始的加工與搬運逐筆相同，已完成實績不變、進行中的工序保留進度。
// 新計畫要通過三道檢查才交給驅動端發布：
//   1. 目前生效的版本照現在的程式重跑，工序要跟批次紀錄一樣（程式改過就不能從它分岔）
//   2. 新計畫在停線時刻的快照等於舊計畫的快照，隔離真的發生在停線那個 tick
//   3. 新版通過 schedule.revised 的 check（停線中、停線 tick、已報工的工序不變），跟批次帳寫入前同一個 check
import { buildSimulation, validateSimulation } from './sim.js';
import { check, operationsOf } from './production-run.js';

// 停線快照：停線 tick 之前發生的一切。事件（含放件、加工開始與完成、換爪）、已派出的任務、
// 已開始的動作與加工（剩餘時間由它們的終點決定）。軌道與機台的占用都由這些任務與加工訂下
export function snapshotOf(sim, tick) {
  return JSON.stringify({ tick, events: sim.events.filter(e => e.tick < tick), tasks: sim.tasks.filter(t => t.accepted < tick),
    spans: sim.spans.filter(s => s.start < tick) });
}

// config：批次快照的布局（factoryConfig）。回 { ok: true, plan, sim } 或 { ok: false, code, message }；
// plan 是 schedule.revised 要帶的 { revision, operations, durationTicks, isolate }
export function reschedule(run, state, config) {
  const fail = (code, message) => ({ ok: false, code, message });
  if (state.status !== 'stopped') return fail('not_stopped', '只有停線中能隔離重排');
  const current = run.revisions.find(r => r.revision === state.revision);
  const op = current.operations.find(o => o.id === state.interlock.operation_id);
  if (!op) return fail('no_piece', '這次停線沒有停在某一件工件上');
  const tick = state.tick, prior = current.isolate ?? [];
  const before = buildSimulation(config, { isolate: prior });
  if (JSON.stringify(operationsOf(before)) !== JSON.stringify(current.operations))
    return fail('recomputed', `第 ${current.revision} 版照目前程式重算後跟批次紀錄不同，不能從它重排`);
  const isolate = [...prior, { piece: op.piece, tick }];
  const after = buildSimulation(config, { isolate });
  const errors = validateSimulation(after);
  if (errors.length) return fail('invalid', `重排後的計畫不成立：${errors.join('；')}`);
  if (!after.isolated.some(x => x.piece === op.piece && x.tick === tick))
    return fail('not_isolated', `${op.piece} 在停線時刻不在 ${op.station} 的進站或出站點，沒有隔離`);
  if (snapshotOf(after, tick) !== snapshotOf(before, tick)) return fail('snapshot_changed', '重排後停線前的計畫變了');
  const plan = { revision: current.revision + 1, operations: operationsOf(after), durationTicks: after.durationTicks, isolate };
  const revised = { ...run, revisions: [...run.revisions, { ...plan, effectiveSeq: state.seq + 1, effectiveTick: tick }] };
  const reason = check(revised, state, { type: 'schedule.revised', seq: state.seq + 1, sim_tick: tick, revision: plan.revision });
  if (reason) return fail(reason, `新版不能發布：${reason}`);
  return { ok: true, plan, sim: after };
}
