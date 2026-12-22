// node tools/architecture-probes.mjs
// 只跑合成資料、記憶體批次帳與假 HTTP 回應。列出目前行為，方便修正後再比較。
import { HttpMes } from '../services/mes/http-mes.js';
import { ProductionLedger } from '../services/production/store.js';
import { runTool } from '../src/agent-tools.js';
import { ORDERS } from '../src/config.js';
import { factoryConfig } from '../src/factory-layout.js';
import { restorePlan, runLayout } from '../src/plan-state.js';
import { newRun, operationsOf } from '../src/production-run.js';
import { judge } from '../src/recognition.js';
import { buildSimulation, validateSimulation } from '../src/sim.js';
import { markOf } from '../src/workpiece-marking.js';

const { draft } = restorePlan(null, { newId: () => 'probe' });
const { layout, resources } = draft;
const order = ORDERS['SO-001'];
const minutes = n => n.toFixed(3);
const routing = run => run.config.railNetwork ? '通用路網' : '舊版路網';

function simulate(plan) {
  const { problems, run } = runLayout(plan.layout, plan.orderId, plan.resources);
  if (problems.length) throw new Error(problems.join('、'));
  return run;
}

function customRecipe(source, route = source.recipe.route, quantity = source.quantity) {
  const recipe = { ...source.recipe, id: source.recipe.id + '-copy', route };
  const config = factoryConfig(layout, { ...source, quantity, recipe });
  const run = buildSimulation(config);
  const errors = [...config.layoutIssues, ...validateSimulation(run)];
  if (errors.length) throw new Error(errors.join('、'));
  return run;
}

console.log('出廠布局 · 合成試算');
const baseline = new Map();
for (const orderId of ['SO-001', 'SO-002', 'SO-003']) {
  const run = simulate({ ...draft, orderId });
  baseline.set(orderId, run);
  const { piecesDone, processCompletions, completedAtMinutes } = run.stats;
  console.log(`${orderId} · ${routing(run)} · ${piecesDone} 件 ${processCompletions} 道 · 完工 ${minutes(completedAtMinutes)} 分 · 交期 ${ORDERS[orderId].dueMinutes} 分`);
}

const original = baseline.get(order.id);
const copy = customRecipe(order);
console.log(`SO-001 只換配方 ID · ${routing(copy)} · 完工 ${minutes(copy.stats.completedAtMinutes)} 分`);

const comparison = runTool('compare_options', { ...draft, orderId: order.id }, { options: [
  { label: '移 CNC-R02 至 B', edits: [{ name: 'move_module', arguments: { id: 'CNC-R02', dock: 'B' } }] },
  { label: '在 B 增購特徵加工機', purchase: { feature: 1 },
    edits: [{ name: 'place_machines', arguments: { machines: [{ type: 'feature', dock: 'B' }] } }] },
] });
if (!comparison.ok) throw new Error(comparison.text);
for (const row of comparison.comparison.rows.filter(r => !r.implicit)) {
  if (row.problems.length) {
    console.log(row.label, row.problems.join('、'));
    continue;
  }
  const run = simulate({ ...draft, orderId: order.id, ...row.trial });
  const count = operationsOf(run).filter(op => op.station === 'CNC-R02').length;
  console.log(`${row.label} · ${routing(run)} · 完工 ${minutes(run.stats.completedAtMinutes)} 分 · 增購估價 ${row.purchaseTotal} 萬元 · 原 CNC-R02 加工 ${count} 道`);
}

const unknown = 'MES-X';
try {
  const run = simulate({ ...draft, orderId: unknown });
  console.log(`未知訂單 ${unknown} · 實際模擬 ${run.config.order.id} / ${run.config.recipe.id}`);
} catch (error) {
  console.log(`未知訂單 ${unknown} · ${error.message}`);
}

const plate = ORDERS['SO-002'];
const route = [...plate.recipe.route, ...plate.recipe.route.slice(1)];
const rework = `返工 ${route.map(s => s.id).join(' → ')}`;
try {
  const ops = operationsOf(customRecipe(plate, route, 1));
  console.log(`${rework} · ${ops.length} 道 · ${new Set(ops.map(op => op.id)).size} 個不同工序 ID`);
} catch (error) {
  console.log(`${rework} · ${error.message}`);
}

// 同一天建兩批，將第一批首件的標記拿到第二批核對。
const mes = new HttpMes({ baseUrl: 'https://mes.invalid', token: 'probe',
  fetch: async () => Response.json({ status: 'queued' }, { status: 202 }) });
const ledger = new ProductionLedger({ path: ':memory:', mes, adapter: 'http', now: () => Date.UTC(2026, 11, 22) });
try {
  const input = { ...newRun({ orderId: order.id, sim: original }), layout, resources, recipeVersion: order.recipe.version };
  const first = ledger.createRun(input).run;
  const second = ledger.createRun(input).run;
  const piece = original.pieces[0].id;
  const mark = markOf({ ...first, piece });
  const reading = { datamatrix: { text: mark.code, confidence: 1 }, ocr: { text: mark.serial, confidence: 1 } };
  const expected = { code: second.recipeCode, piece, date: second.date };
  console.log(`同日同配方跨批 ${piece} · 兩批同碼 ${mark.code === markOf({ ...second, piece }).code} · 舊件判定 ${judge(reading, expected).result}`);

  const reply = await ledger.callMes(first.id, 'publish_schedule');
  const { state, transactions } = ledger.getRun(first.id);
  console.log(`模擬 MES 回 202 queued · ok=${reply.ok} · 交易 ${transactions[0]?.state ?? '無'} · 已確認派工版號 ${state.published} · transaction_id=${reply.result?.transaction_id ?? '無'}`);
} finally {
  ledger.close();
  mes.close();
}
