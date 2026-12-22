import { operationsOf } from '../production-run.js';

// 同一張時刻表在回放期間不變。改排或換單時會換一份 sim。
const schedules = new WeakMap();
export function sceneOperations(sim) {
  if (!schedules.has(sim)) schedules.set(sim, operationsOf(sim));
  return schedules.get(sim);
}

// 到了預定終點但 MES 尚未確認出站，A 與 E 都先不計入完成。
export function completedOperations(sim, state) {
  return sceneOperations(sim).filter(op => op.end <= state.tick &&
    !(op.end === state.tick && state.machines[op.station].status === 'awaiting_track_out')).length;
}
