import assert from 'node:assert/strict';
import test from 'node:test';
import { runTool } from '../src/agent-tools.js';
import { compareDraft, previewSchedule } from '../src/console/planning.js';
import { pickOption } from '../src/plan-options.js';
import { editDraft, restorePlan } from '../src/plan-state.js';

const fresh = () => restorePlan(null, { newId: () => 'trial' });
const draftOf = plan => ({ ...plan.draft, base: plan.applied.layout });

test('local planning compares actual drafts and only returns changes through the existing picker', () => {
  const plan = fresh(), draft = draftOf(plan), before = structuredClone(plan);
  const { comparison } = compareDraft(draft);
  const [current, move, buy] = comparison.rows;
  assert.deepEqual(comparison.rows.map(r => r.completedMinutes), [257.4, 226, 226]);
  assert.deepEqual(comparison.rows.map(r => r.recommended), [false, true, false]);
  assert.equal(previewSchedule(draft, current).config.stations['CNC-R02'].socket, 'CNC-R02');
  const moved = previewSchedule(draft, move);
  assert.equal(moved.config.stations['CNC-R02'].socket, 'B');
  assert.equal(moved.operations.length, 42);
  assert.ok(moved.operations.every(op => op.end > op.start && moved.pieces.includes(op.piece)));
  assert.equal(Object.keys(previewSchedule(draft, buy).config.stations).length, 9);
  assert.equal(pickOption(draft, comparison, buy.index).purchase[0].subtotal, 420);
  assert.deepEqual(plan, before);
  const edited = editDraft(plan, move.trial);
  assert.match(pickOption(edited.draft, comparison, buy.index).error, /失效/);
  const next = compareDraft(draftOf(edited));
  assert.equal(next.dock, 'CNC-R02');
  assert.equal(next.comparison.rows[0].changes, 1);
  assert.equal(next.comparison.rows[0].completedMinutes, 226);
});

test('missing equipment can be replaced from stock, keeping the applied layout as a separate reference', () => {
  const plan = fresh();
  const removed = runTool('remove_module', plan.draft, { ids: ['CNC-R02'] });
  const draft = draftOf(editDraft(plan, removed.change));
  const { comparison } = compareDraft(draft, 'CNC-R02', 'B');
  const [current, stock, applied] = comparison.rows;
  assert.equal(previewSchedule(draft, current), null);
  assert.ok(stock.recommended);
  assert.equal(stock.purchase.length, 0);
  assert.equal(stock.equipment.length, 0);
  assert.equal(applied.implicit, true);
  assert.equal(applied.trial.layout, plan.applied.layout);
});

test('equipment, quantities and prices follow the selected recipe and live resources', () => {
  const draft = draftOf(fresh());
  draft.resources.prices.grind = 99;
  for (const [orderId, count] of [['SO-002', 18], ['SO-003', 24]]) {
    const order = { ...draft, orderId };
    const { machines, comparison } = compareDraft(order, 'GRIND-01', 'B');
    assert.ok(machines.every(m => m.type !== 'feature'));
    assert.equal(comparison.rows[2].purchaseTotal, 99);
    assert.equal(previewSchedule(order, comparison.rows[0]).operations.length, count);
  }
});

test('occupied docks and infeasible layouts do not invent schedules', () => {
  const draft = draftOf(fresh());
  const purchase = compareDraft(draft).comparison.rows[2].trial;
  const full = compareDraft({ ...draft, ...purchase });
  assert.equal(full.docks.length, 0);
  assert.ok(full.comparison.rows.every(r => r.current || r.implicit));
  const cramped = { ...draft, resources: { ...draft.resources, floor: { width: 10, depth: 10 } } };
  for (const row of compareDraft(cramped).comparison.rows) {
    assert.ok(row.problems.length);
    assert.equal(previewSchedule(cramped, row), null);
  }
  assert.throws(() => compareDraft({ ...draft, orderId: 'UNKNOWN' }), /訂單/);
});
