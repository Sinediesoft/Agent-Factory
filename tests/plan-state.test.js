import assert from 'node:assert/strict';
import test from 'node:test';
import { catalog, commitModule, defaultResources, inspectModule, nextModule, placedCounts, placementTargets, restoreFactoryLayout } from '../src/factory-layout.js';
import { applyDraft, discardDraft, draftChanges, editDraft, restorePlan, runLayout } from '../src/plan-state.js';

const NOW = new Date('2026-12-19T12:00:00Z');
const ids = () => { let n = 0; return () => `draft-${++n}`; };
const fresh = () => restorePlan(null, { newId: ids(), now: NOW });
function moveWireToB(layout) {
  const row = layout.modules.find(r => r.id === 'WIRE-01');
  return commitModule(layout, row, placementTargets(layout, row, 0).find(t => t.id === 'B').pose);
}
const withoutGrinder = layout => ({ ...layout, modules: layout.modules.filter(r => r.id !== 'GRIND-01') });

test('the old module-layout.v2 save becomes the SO-001 applied layout, and the draft starts equal to it', () => {
  const moved = moveWireToB(restoreFactoryLayout());
  const plan = restorePlan(null, { legacyLayout: JSON.stringify(moved), newId: ids(), now: NOW });
  assert.deepEqual(plan.applied.layout, restoreFactoryLayout(JSON.stringify(moved)));
  assert.deepEqual([plan.applied.orderId, plan.applied.recipeVersion], ['SO-001', '1.74-cmm-synthetic']);
  assert.deepEqual([plan.draft.id, plan.draft.revision, plan.draft.orderId], ['draft-1', 0, 'SO-001']);
  assert.deepEqual(plan.draft.layout, plan.applied.layout);
  assert.deepEqual(draftChanges(plan), []);
});

test('editing changes only the draft; discarding returns it to the applied layout under a new id', () => {
  const start = fresh();
  const edited = editDraft(editDraft(start, { layout: moveWireToB(start.draft.layout) }), { layout: withoutGrinder(moveWireToB(start.draft.layout)) });
  assert.equal(edited.draft.revision, 2);
  assert.equal(edited.applied, start.applied);
  assert.deepEqual(draftChanges(edited), ['GRIND-01', 'WIRE-01']);
  const discarded = discardDraft(edited, () => 'draft-9');
  assert.deepEqual([discarded.draft.id, discarded.draft.revision], ['draft-9', 0]);
  assert.deepEqual(discarded.draft.layout, start.applied.layout);
  assert.deepEqual(draftChanges(discarded), []);
});

test('applying a valid draft makes it the applied layout and returns the run the replay will use', () => {
  const start = fresh(), edited = editDraft(start, { layout: moveWireToB(start.draft.layout) });
  const { plan, result, problems } = applyDraft(edited, { now: NOW });
  assert.equal(problems, undefined);
  assert.equal(plan.applied.layout, edited.draft.layout);
  assert.equal(plan.applied.appliedAt, NOW.toISOString());
  assert.deepEqual(plan.draft, edited.draft); // 套用不是改草稿，版號不動
  assert.deepEqual(draftChanges(plan), []);
  assert.equal(result.run.stats.completedAtMinutes, runLayout(edited.draft.layout, 'SO-001', edited.draft.resources).run.stats.completedAtMinutes);
});

test('a draft that fails the layout check, the configuration or the simulation leaves the applied layout as it was', () => {
  const start = fresh(), edited = editDraft(start, { layout: withoutGrinder(start.draft.layout) });
  const missing = applyDraft(edited);
  assert.equal(missing.plan, edited);
  assert.deepEqual(missing.problems, ['平面研磨：沒有接軌的平面研磨機']);
  const thrown = applyDraft(edited, { run: () => { throw new Error('配置失敗'); } });
  assert.deepEqual([thrown.plan, thrown.problems], [edited, ['配置失敗']]);
  const invalid = applyDraft(edited, { run: () => ({ problems: ['P01 同時被兩個持有者持有'] }) });
  assert.deepEqual([invalid.plan, invalid.problems], [edited, ['P01 同時被兩個持有者持有']]);
});

test('draft and applied layouts both survive a reload; a broken save falls back to the old layout file', () => {
  const start = fresh(), edited = editDraft(start, { layout: moveWireToB(start.draft.layout) });
  const restored = restorePlan(JSON.stringify(edited));
  assert.deepEqual(restored, edited);
  assert.deepEqual(draftChanges(restored), ['WIRE-01']);
  const broken = JSON.stringify({ ...edited, draft: { ...edited.draft, orderId: 'SO-404' } });
  const fallback = restorePlan(broken, { newId: () => 'draft-new', now: NOW });
  assert.deepEqual([fallback.draft.id, fallback.draft.revision], ['draft-new', 0]);
  assert.deepEqual(fallback.applied.layout, restoreFactoryLayout());
});

// P2-2：場地、庫存與示範單價
const withResources = (plan, change) => editDraft(plan, { resources: { ...plan.draft.resources, ...change } });

test('the default resources match the shipped scene: every movable module is in stock and nothing is over or outside', () => {
  const plan = fresh(), { resources, layout } = plan.draft;
  assert.deepEqual(resources.floor, { width: 65, depth: 50 });
  assert.deepEqual(placedCounts(layout), resources.stock);
  // 料倉與換爪站的 5 段停靠支軌是場地的一部分，不占庫存
  assert.equal(resources.stock.dock, layout.modules.filter(r => r.type === 'dock').length - 5);
  assert.deepEqual(runLayout(layout, 'SO-001', resources).problems, []);
  assert.ok(Object.keys(catalog).every(type => resources.prices[type] > 0));
});

test('a floor that leaves CMM-01 outside and a wire-cut stock of 0 both block applying, and the applied plan stays', () => {
  const start = fresh();
  const edited = withResources(start, { floor: { width: 56, depth: 50 }, stock: { ...start.draft.resources.stock, wire: 0 } });
  assert.equal(edited.draft.revision, 1);
  assert.deepEqual(draftChanges(edited), ['場地', '庫存']);
  const out = applyDraft(edited);
  assert.equal(out.plan, edited);
  assert.deepEqual(out.problems, ['線切割機 配置 1 台，庫存 0 台', 'CMM-01、DOCK-CMM-01 超出場地邊界']);
  // 只改單價不影響能不能套用，但一樣是草稿改動
  const priced = withResources(start, { prices: { ...start.draft.resources.prices, wire: 999 } });
  assert.deepEqual(draftChanges(priced), ['單價']);
  assert.equal(applyDraft(priced, { now: NOW }).plan.applied.resources.prices.wire, 999);
});

test('clearing the draft returns every placed count to 0 and leaves the stock totals alone', () => {
  const start = fresh(), fixed = ['DOCK-RAW', 'DOCK-WIP', 'DOCK-FG', 'DOCK-T1', 'DOCK-T2'];
  const layout = { ...start.draft.layout, modules: start.draft.layout.modules.filter(r => fixed.includes(r.id)), preferred: {} };
  assert.equal(layout.modules.length, 5);
  const cleared = editDraft(start, { layout });
  assert.ok(Object.values(placedCounts(cleared.draft.layout)).every(n => n === 0));
  assert.deepEqual(cleared.draft.resources.stock, start.draft.resources.stock);
  assert.ok(!runLayout(cleared.draft.layout, 'SO-001', cleared.draft.resources).problems.some(p => p.includes('庫存') || p.includes('邊界')));
});

test('placing follows the draft floor: a bigger floor takes a machine past the shipped edge and it survives a reload', () => {
  const start = fresh(), big = { width: 90, depth: 50 };
  const layout = start.draft.layout, row = nextModule(layout, 'grind'), p = { x: 40, z: 0, turn: 0 };
  assert.equal(inspectModule(layout, row, p).valid, false);
  assert.equal(inspectModule(layout, row, p, big).valid, true);
  const edited = editDraft(withResources(start, { floor: big }), { layout: commitModule(layout, row, p, big) });
  const restored = restorePlan(JSON.stringify(edited));
  assert.deepEqual(restored, edited);
  // 場地縮回去：草稿照樣存得住，只是套用被擋
  const shrunk = withResources(restored, { floor: defaultResources().floor });
  assert.deepEqual(restorePlan(JSON.stringify(shrunk)), shrunk);
  assert.ok(applyDraft(shrunk).problems.includes(row.id + ' 超出場地邊界'));
});

test('a P2-1 save without resources reads as the default resources; bad resources fall back to the old layout file', () => {
  const start = fresh(), edited = editDraft(start, { layout: moveWireToB(start.draft.layout) });
  const strip = ({ resources, ...rest }) => rest;
  const old = JSON.stringify({ draft: strip(edited.draft), applied: strip(edited.applied) });
  assert.deepEqual(restorePlan(old), edited);
  const negative = withResources(start, { stock: { ...start.draft.resources.stock, robot: -1 } });
  assert.equal(restorePlan(JSON.stringify(negative), { newId: () => 'draft-new', now: NOW }).draft.id, 'draft-new');
});
