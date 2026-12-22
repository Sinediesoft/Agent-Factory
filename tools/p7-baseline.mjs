// P7-0 固定基準。node tools/p7-baseline.mjs 只比對，加 --write 才重寫 tests/fixtures/p7/baseline.json。
// 檔案同時保存輸入（訂單、布局、資源）與輸出（工序表、設備、估價），之後的版本從同一份輸入重算來比對。
// 時間一律用整數 tick（0.1 秒），不用四捨五入後的分鐘。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { runTool } from '../src/agent-tools.js';
import { DEMO, ORDERS } from '../src/config.js';
import { defaultResources, factoryConfig, layoutSnapshot, restoreFactoryLayout } from '../src/factory-layout.js';
import { layoutDiff } from '../src/layout-diff.js';
import { runLayout } from '../src/plan-state.js';
import { operationsOf } from '../src/production-run.js';
import { buildSimulation, validateSimulation } from '../src/sim.js';

const FILE = new URL('../tests/fixtures/p7/baseline.json', import.meta.url);

export const OPTIONS = [
  { label: '維持原狀' },
  { label: '移 CNC-R02 至 B', edits: [{ name: 'move_module', arguments: { id: 'CNC-R02', dock: 'B' } }] },
  { label: '在 B 增購特徵加工機', purchase: { feature: 1 },
    edits: [{ name: 'place_machines', arguments: { machines: [{ type: 'feature', dock: 'B' }] } }] },
];

export const freshInput = () => ({
  layout: restoreFactoryLayout(null), resources: defaultResources(),
  orders: Object.values(ORDERS).map(o => ({ id: o.id, recipe: o.recipe.id, version: o.recipe.version,
    quantity: o.quantity, dueMinutes: o.dueMinutes, route: o.recipe.route.map(s => s.id) })),
});

const tickOf = run => Math.round(run.stats.completedAtMinutes * 60 / run.config.quantumSeconds);
const schedule = run => ({ routing: run.config.railNetwork ? 'network' : 'legacy', completedTick: tickOf(run),
  operations: operationsOf(run).map(o => [o.id, o.station, o.start, o.end]) });

// 現行程式照布局與配方 ID 決定路由
export function currentSchedule(layout, orderId, resources) {
  const { problems, run } = runLayout(layout, orderId, resources);
  if (problems.length) throw new Error(problems.join('、'));
  return schedule(run);
}

// 通用路網的對照。現在沒有路由選項，只能換配方 ID 避開出廠時刻表；P7-1 有 routing_version 後改用它，基準檔不變。
export function networkSchedule(layout, orderId) {
  const order = ORDERS[orderId];
  const config = factoryConfig(layout, { ...order, recipe: { ...order.recipe, id: `${order.recipe.id}-network` } });
  const run = buildSimulation(config), errors = [...config.layoutIssues, ...validateSimulation(run)];
  if (errors.length) throw new Error(errors.join('、'));
  return schedule(run);
}

const devices = layout => layoutSnapshot(layout).modules.filter(m => ['machine', 'robot'].includes(m.group))
  .map(({ id, type, dock }) => ({ id, type, dock }));

export function buildBaseline({ layout, resources }) {
  const draft = { id: 'p7', revision: 0, orderId: 'SO-001', layout, resources, base: layout };
  const { comparison } = runTool('compare_options', draft, { options: OPTIONS });
  const options = comparison.rows.map(row => {
    const trial = { resources, ...row.trial };
    return { label: row.label, recommended: row.recommended, purchase: row.purchase, purchaseTotal: row.purchaseTotal,
      changes: layoutDiff(layout, trial.layout).entries.filter(e => e.kind !== 'kept').map(({ id, kind }) => ({ id, kind })),
      stock: trial.resources.stock, devices: devices(trial.layout), ...networkSchedule(trial.layout, 'SO-001') };
  });
  return { options, recommendation: comparison.recommendation,
    legacy: currentSchedule(layout, 'SO-001', resources),
    otherOrders: Object.fromEntries(['SO-002', 'SO-003'].map(id => [id, networkSchedule(layout, id)])) };
}

export const readBaseline = () => JSON.parse(readFileSync(FILE, 'utf8'));

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const sha256 = path => createHash('sha256').update(readFileSync(new URL(`../${path}`, import.meta.url))).digest('hex');
  if (process.argv.includes('--write')) {
    const input = freshInput(), history = 'tests/fixtures/hermes-sync/requests/so001_normal.json';
    const data = {
      frozen: { commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), node: process.version,
        lockfileSha256: sha256('package-lock.json'), simulator: DEMO.version, quantumSeconds: DEMO.quantumSeconds,
        seed: null, seedNote: '排程器沒有亂數，同輸入必得同結果', history: { path: history, sha256: sha256(history) } },
      input, output: buildBaseline(input),
    };
    mkdirSync(new URL('.', FILE), { recursive: true });
    // 每道工序、每台設備各一行，差異看得懂
    const text = JSON.stringify(data, null, 1).replace(/[[{]\n[^[\]{}]*[\]}]/g, s => s.replace(/\n\s*/g, ' '));
    writeFileSync(FILE, `${text}\n`);
  }
  const { input, output } = readBaseline();
  const same = isDeepStrictEqual(buildBaseline(input), output);
  const m = tick => (tick * DEMO.quantumSeconds / 60).toFixed(3);
  for (const o of output.options) console.log(`${o.label} · 通用路網 · ${m(o.completedTick)} 分 · 增購 ${o.purchaseTotal} 萬元 · 改動 ${o.changes.map(c => `${c.id} ${c.kind}`).join('、') || '無'}`);
  console.log(`維持原狀 · 出廠路由 · ${m(output.legacy.completedTick)} 分`);
  console.log(output.recommendation.text);
  console.log(same ? '與基準相同' : '與基準不同');
  if (!same) process.exitCode = 1;
}
