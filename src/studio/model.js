// Use the same tools as the editor, on a private copy. The studio never opens a batch or reads saved plans.
import { ORDERS } from '../config.js';
import { runTool } from '../agent-tools.js';
import { restorePlan, runLayout } from '../plan-state.js';
import { operationsOf } from '../production-run.js';
import { stateAt } from '../playback.js';

const options = [
  { label: '保留出廠布局' },
  { label: '移 CNC-R02 至 B 位', edits: [{ name: 'move_module', arguments: { id: 'CNC-R02', dock: 'B' } }] },
  { label: 'B 位增購特徵加工機', purchase: { feature: 1 },
    edits: [{ name: 'place_machines', arguments: { machines: [{ type: 'feature', dock: 'B' }] } }] },
];

export const time = tick => {
  const seconds = Math.floor(tick / 10);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(v => String(v).padStart(2, '0')).join(':');
};

export function scenarios(orderId) {
  if (!Object.hasOwn(ORDERS, orderId)) throw Error('找不到示範訂單');
  const { draft } = restorePlan(null, { newId: () => 'preview' });
  const { comparison } = runTool('compare_options', { ...draft, orderId }, { options });
  return comparison.rows.map(row => {
    if (!row.trial || row.problems.length) throw Error(row.problems.join('、') || '方案無法試算');
    const { layout, resources = draft.resources } = row.trial;
    const { config, run, problems } = runLayout(layout, orderId, resources);
    if (problems.length) throw Error(problems.join('、'));
    const operations = operationsOf(run);
    return { row, config, run, operations, order: ORDERS[orderId], ids: Object.keys(config.stations),
      margin: ORDERS[orderId].dueMinutes - run.stats.completedAtMinutes };
  });
}

export function snapshot(scenario, tick) {
  const state = stateAt(scenario.run, tick);
  const machines = Object.values(state.machines);
  return {
    ...state, busy: machines.filter(m => m.status === 'processing').length,
    ready: machines.filter(m => m.status === 'ready').length,
    steps: scenario.operations.filter(op => op.end <= tick).length,
  };
}
