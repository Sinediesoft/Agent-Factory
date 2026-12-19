// P2-6：規劃起點與草稿的差異。草稿改動用 Hermes 的工具做，跟畫面上看到的是同一條路。
import assert from 'node:assert/strict';
import test from 'node:test';
import { runTool } from '../src/agent-tools.js';
import { defaultResources, restoreFactoryLayout } from '../src/factory-layout.js';
import { layoutDiff, motionSchedule } from '../src/layout-diff.js';

const start = { id: 'd', revision: 0, orderId: 'SO-001', layout: restoreFactoryLayout(), resources: defaultResources() };
const plus = (type, n) => ({ ...start.resources, stock: { ...start.resources.stock, [type]: start.resources.stock[type] + n } });
function edit(name, args, draft = start) {
  const out = runTool(name, draft, args);
  assert.ok(out.change, out.text.split('\n完整資料')[0]);
  return out.change.layout;
}
const zero = { kept: 0, removed: 0, added: 0, moved: 0, reattached: 0 };
const counts = (diff, over) => assert.deepEqual(diff.counts, { ...zero, kept: diff.entries.length - Object.values(over).reduce((a, b) => a + b, 0), ...over });
const only = (diff, kind) => diff.entries.filter(e => e.kind === kind);

test('an unchanged draft keeps every module and changes no stock', () => {
  const diff = layoutDiff(start.layout, start.layout);
  counts(diff, {});
  assert.equal(diff.counts.kept, start.layout.modules.length);
  assert.deepEqual(diff.stock, {});
});

test('a removed machine is listed once and goes back to stock', () => {
  const diff = layoutDiff(start.layout, edit('remove_module', { ids: ['WIRE-01'] }));
  counts(diff, { removed: 1 });
  assert.deepEqual(only(diff, 'removed').map(e => [e.id, e.before.dock, e.after]), [['WIRE-01', 'A', null]]);
  assert.deepEqual(diff.stock, { wire: -1 });
});

test('a machine placed from stock is added at its dock', () => {
  const diff = layoutDiff(start.layout, edit('place_machines', { machines: [{ type: 'feature', dock: 'B' }] },
    { ...start, resources: plus('feature', 1) }));
  counts(diff, { added: 1 });
  assert.deepEqual(only(diff, 'added').map(e => [e.type, e.before, e.after.dock]), [['feature', null, 'B']]);
  assert.deepEqual(diff.stock, { feature: 1 });
});

test('a machine moved to another dock counts as moved, not also as reattached', () => {
  const diff = layoutDiff(start.layout, edit('move_module', { id: 'WIRE-01', dock: 'B' }));
  counts(diff, { moved: 1 });
  assert.deepEqual(only(diff, 'moved').map(e => [e.id, e.before.dock, e.after.dock]), [['WIRE-01', 'A', 'B']]);
  assert.equal(diff.entries.filter(e => e.id === 'WIRE-01').length, 1);
  assert.deepEqual(diff.stock, {});
});

test('a rail that stays put but loses a neighbour is reattached', () => {
  const diff = layoutDiff(start.layout, edit('remove_module', { ids: ['DOCK-WIRE-B'] }));
  counts(diff, { removed: 1, reattached: 1 });
  const [ring] = only(diff, 'reattached');
  assert.equal(ring.id, 'RING-WIRE');
  assert.deepEqual([ring.before.links, ring.after.links], [['DOCK-WIRE-01', 'DOCK-WIRE-B', 'JCT-WIRE'], ['DOCK-WIRE-01', 'JCT-WIRE']]);
  assert.deepEqual(diff.stock, { dock: -1 });
});

test('the motion plays removals, then moves, then additions, 0.6 s each and 10 s at most per call', () => {
  const draft = { ...start, resources: plus('feature', 1) };
  const layout = edit('place_machines', { machines: [{ type: 'feature', dock: 'A' }] },
    { ...draft, layout: edit('move_module', { id: 'WIRE-01', dock: 'B' }, draft) });
  const steps = motionSchedule(layoutDiff(start.layout, { ...layout, modules: layout.modules.filter(r => r.id !== 'R2') }));
  assert.deepEqual(steps.map(s => [s.kind, s.id]), [['removed', 'R2'], ['moved', 'WIRE-01'], ['added', 'CNC-FEAT-01']]);
  assert.ok(steps.every(s => Math.abs(s.end - s.start - 0.6) < 1e-9));
  const cleared = motionSchedule(layoutDiff(start.layout, edit('clear_layout', {})));
  assert.ok(cleared.length > 17, `清空場地拿掉 ${cleared.length} 個模組`);
  assert.ok(Math.abs(cleared.at(-1).end - 10) < 1e-9);
});
