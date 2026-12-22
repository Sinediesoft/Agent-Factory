// P2-7：方案排序、推薦與選用（主企劃 6.5、11.2）。試算經 compare_options，排名在 plan-options.js。
import assert from 'node:assert/strict';
import test from 'node:test';
import { runTool } from '../src/agent-tools.js';
import { defaultResources, restoreFactoryLayout } from '../src/factory-layout.js';
import { pickOption, purchaseLines } from '../src/plan-options.js';
import { editDraft, restorePlan } from '../src/plan-state.js';

// 出廠布局（SO-001 完工 246 分鐘，交期 240，晚 6）同時是草稿與規劃起點
const plan = (resources = defaultResources()) => {
  const start = restorePlan(null, { newId: () => 'draft-1', now: new Date('2026-12-19T00:00:00Z') });
  return { draft: { ...start.draft, resources }, applied: { ...start.applied, resources } };
};
const forHermes = p => ({ ...p.draft, base: p.applied.layout });
const priced = prices => ({ ...defaultResources(), prices: { ...defaultResources().prices, ...prices } });
const machines = list => ({ name: 'place_machines', arguments: { machines: list.map(([type, dock]) => ({ type, dock })) } });
const compare = (draft, options) => runTool('compare_options', draft, { options });
const byLabel = (out, name) => out.data.options.find(o => o.label === name);
const summary = out => out.data.options.map(o => [o.label, o.completedMinutes, o.changes, o.rank, o.recommended]);

const featureAtB = { label: 'B 位加特徵加工', edits: [machines([['feature', 'B']])], purchase: { feature: 1 } };
const swapRough = { label: '第二台粗加工換放電、B 位加品檢',
  edits: [{ name: 'remove_module', arguments: { ids: ['CNC-R01'] } }, machines([['edm', 'CNC-R01'], ['cmm', 'B']])], purchase: { edm: 1, cmm: 1 } };

test('of two on-time options the one with fewer changes is recommended even when the other is faster and cheaper', () => {
  const p = plan(priced({ feature: 420, edm: 100, cmm: 50 }));
  const out = compare(forHermes(p), [featureAtB, swapRough]);
  assert.deepEqual(summary(out), [
    ['B 位加特徵加工', 226, 1, 1, true],
    ['第二台粗加工換放電、B 位加品檢', 215.5, 3, 2, false],
    ['不改動（沿用正式布局）', 246, 0, 3, true], // 現有配置都晚交：並列最快的現有方案
  ]);
  assert.deepEqual([byLabel(out, featureAtB.label).purchaseTotal, byLabel(out, swapRough.label).purchaseTotal], [420, 150]);
  assert.equal(out.data.recommendation.rule, 'existing_late');
  assert.deepEqual(out.data.recommendation.labels, ['不改動（沿用正式布局）', 'B 位加特徵加工']);

  // 只改單價，排名與推薦不變
  const repriced = compare(forHermes(plan(priced({ feature: 1, edm: 900, cmm: 900 }))), [featureAtB, swapRough]);
  assert.deepEqual(summary(repriced), summary(out));
  assert.deepEqual(byLabel(repriced, featureAtB.label).purchaseTotal, 1);
});

test('when the current line is already on time the zero-change option is kept and recommended', () => {
  // 先把 B 位特徵加工套用進正式布局：226 分鐘，準時
  const start = plan(priced({ feature: 420 }));
  const resources = { ...start.draft.resources, stock: { ...start.draft.resources.stock, feature: 2, edm: 2 } };
  const layout = runTool('place_machines', { ...start.draft, resources }, featureAtB.edits[0].arguments).change.layout;
  const p = { draft: { ...start.draft, layout, resources }, applied: { ...start.applied, layout, resources } };
  const faster = { label: '第二台粗加工換放電', edits: [{ name: 'remove_module', arguments: { ids: ['CNC-R01'] } }, machines([['edm', 'CNC-R01']])] };
  const out = compare(forHermes(p), [faster]);
  const [option, keep] = out.data.options;
  assert.ok(option.completedMinutes < keep.completedMinutes, `${option.completedMinutes} 應該比 ${keep.completedMinutes} 快`);
  assert.deepEqual([keep.label, keep.implicit, keep.changes, keep.lateMinutes, keep.recommended, keep.rank], ['不改動（沿用正式布局）', true, 0, 0, true, 1]);
  assert.deepEqual([option.changes, option.recommended, option.rank], [2, false, 2]);
  assert.equal(out.data.recommendation.rule, 'on_time');
  // 零改動就是目前草稿：方案表不給選用
  assert.deepEqual(pickOption(p.draft, out.comparison, keep.index), { error: '草稿已經是這個方案' });
});

test('when every in-stock option is late the fastest one and the purchase option are listed together, and nothing changes before confirming', () => {
  const p = plan(priced({ feature: 100, dock: 50 }));
  const moveRough = { label: '第二台粗加工移到 B 位', edits: [{ name: 'move_module', arguments: { id: 'CNC-R01', dock: 'B' } }] };
  const buy = { label: '增購兩台特徵加工與一段停靠支軌', purchase: { feature: 2, dock: 1 }, edits: [
    { name: 'place_tracks', arguments: { pieces: [{ shape: 'dock', attach: { rail: 'RING-EDM', port: 2 } }] } },
    machines([['feature', 'B'], ['feature', 'SPUR-01']])] };
  const before = JSON.stringify(p);
  const out = compare(forHermes(p), [moveRough, buy]);
  assert.equal(JSON.stringify(p), before);
  assert.deepEqual(summary(out), [
    ['第二台粗加工移到 B 位', 256.7, 1, 3, false],
    ['增購兩台特徵加工與一段停靠支軌', 251.2, 4, 2, true], // 新支軌、兩台機台，加上接了新支軌的 RING-EDM（改接）
    ['不改動（沿用正式布局）', 246, 0, 1, true], // 移機比現況慢，最快的現有方案就是不改動
  ]);
  const row = byLabel(out, buy.label);
  assert.deepEqual(row.purchase.map(x => [x.label, x.quantity, x.price, x.subtotal]), [['CNC 特徵加工', 2, 100, 200], ['停靠支軌', 1, 50, 50]]);
  assert.equal(row.purchaseTotal, 250);
  assert.match(out.text, /增購後仍晚交/);
  assert.match(out.data.priceNote, /模擬估價/);

  // 選用增購方案：先拿到要確認的庫存變更，草稿、訂單、正式布局都還沒動
  const picked = pickOption(p.draft, out.comparison, row.index);
  assert.deepEqual(purchaseLines(p.draft.resources, picked.purchase), [
    'CNC 特徵加工 庫存 1 → 3（2 × 100 ＝ 200 萬元）', '停靠支軌 庫存 11 → 12（1 × 50 ＝ 50 萬元）']);
  assert.equal(JSON.stringify(p), before);
  // 確認後才寫進草稿：庫存加上增購量，訂單與正式布局不變
  const after = editDraft(p, picked.change);
  assert.deepEqual([after.draft.resources.stock.feature, after.draft.resources.stock.dock], [3, 12]);
  assert.equal(after.draft.orderId, p.draft.orderId);
  assert.equal(after.applied, p.applied);
  assert.equal(runTool('run_simulation', after.draft).data.completedMinutes, 251.2);
  // 草稿改過之後，這份比較失效
  assert.match(pickOption(after.draft, out.comparison, row.index).error, /已經失效/);
});

test('an option that lays a new spur reports the spur code, so Hermes can place a machine on it in the next comparison', () => {
  const p = plan(priced({ feature: 100, dock: 50 }));
  const spur = { label: '接一段停靠支軌', purchase: { dock: 1 },
    edits: [{ name: 'place_tracks', arguments: { pieces: [{ shape: 'dock', attach: { rail: 'RING-EDM', port: 2 } }] } }] };
  const out = compare(forHermes(p), [spur]);
  assert.deepEqual(byLabel(out, spur.label).newDocks, ['SPUR-01']);
  assert.match(out.text, /接一段停靠支軌：[^\n]*新停靠位 SPUR-01/);
});

test('with a required machine missing from stock the gap is listed without a finish time', () => {
  const start = plan();
  const resources = { ...start.draft.resources, stock: { ...start.draft.resources.stock, grind: 0 } };
  const layout = runTool('remove_module', start.draft, { ids: ['GRIND-01'] }).change.layout;
  const p = { draft: { ...start.draft, orderId: 'SO-002', layout, resources }, applied: { ...start.applied, orderId: 'SO-002', layout, resources } };
  const out = compare(forHermes(p), [{ label: '增購研磨機', edits: [machines([['grind', 'GRIND-01']])], purchase: { grind: 1 } }]);
  const [buy, keep] = out.data.options;
  assert.deepEqual([keep.completedMinutes, keep.rank, keep.problems], [null, null, ['平面研磨：沒有接軌的平面研磨機']]);
  assert.deepEqual([buy.rank, buy.recommended, buy.lateMinutes], [1, true, 0]);
  assert.equal(out.data.recommendation.rule, 'no_feasible_existing');
  assert.match(out.data.recommendation.text, /缺口：平面研磨：沒有接軌的平面研磨機/);
});
