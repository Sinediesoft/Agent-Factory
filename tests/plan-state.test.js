import assert from 'node:assert/strict';
import test from 'node:test';
import { commitModule, placementTargets, restoreFactoryLayout } from '../src/factory-layout.js';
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
  const edited = editDraft(editDraft(start, moveWireToB(start.draft.layout)), withoutGrinder(moveWireToB(start.draft.layout)));
  assert.equal(edited.draft.revision, 2);
  assert.equal(edited.applied, start.applied);
  assert.deepEqual(draftChanges(edited), ['GRIND-01', 'WIRE-01']);
  const discarded = discardDraft(edited, () => 'draft-9');
  assert.deepEqual([discarded.draft.id, discarded.draft.revision], ['draft-9', 0]);
  assert.deepEqual(discarded.draft.layout, start.applied.layout);
  assert.deepEqual(draftChanges(discarded), []);
});

test('applying a valid draft makes it the applied layout and returns the run the replay will use', () => {
  const start = fresh(), edited = editDraft(start, moveWireToB(start.draft.layout));
  const { plan, result, problems } = applyDraft(edited, { now: NOW });
  assert.equal(problems, undefined);
  assert.equal(plan.applied.layout, edited.draft.layout);
  assert.equal(plan.applied.appliedAt, NOW.toISOString());
  assert.equal(plan.draft, edited.draft); // 套用不是改草稿，版號不動
  assert.deepEqual(draftChanges(plan), []);
  assert.equal(result.run.stats.completedAtMinutes, runLayout(edited.draft.layout, 'SO-001').run.stats.completedAtMinutes);
});

test('a draft that fails the layout check, the configuration or the simulation leaves the applied layout as it was', () => {
  const start = fresh(), edited = editDraft(start, withoutGrinder(start.draft.layout));
  const missing = applyDraft(edited);
  assert.equal(missing.plan, edited);
  assert.deepEqual(missing.problems, ['平面研磨：沒有接軌的平面研磨機']);
  const thrown = applyDraft(edited, { run: () => { throw new Error('配置失敗'); } });
  assert.deepEqual([thrown.plan, thrown.problems], [edited, ['配置失敗']]);
  const invalid = applyDraft(edited, { run: () => ({ problems: ['P01 同時被兩個持有者持有'] }) });
  assert.deepEqual([invalid.plan, invalid.problems], [edited, ['P01 同時被兩個持有者持有']]);
});

test('draft and applied layouts both survive a reload; a broken save falls back to the old layout file', () => {
  const start = fresh(), edited = editDraft(start, moveWireToB(start.draft.layout));
  const restored = restorePlan(JSON.stringify(edited));
  assert.deepEqual(restored, edited);
  assert.deepEqual(draftChanges(restored), ['WIRE-01']);
  const broken = JSON.stringify({ ...edited, draft: { ...edited.draft, orderId: 'SO-404' } });
  const fallback = restorePlan(broken, { newId: () => 'draft-new', now: NOW });
  assert.deepEqual([fallback.draft.id, fallback.draft.revision], ['draft-new', 0]);
  assert.deepEqual(fallback.applied.layout, restoreFactoryLayout());
});
