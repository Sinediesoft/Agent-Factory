import assert from 'node:assert/strict';
import test from 'node:test';
import { scenarios, snapshot, time } from '../src/studio/model.js';
import { ORDERS } from '../src/config.js';

test('the preview compares fresh copies without mutating the factory layout', () => {
  const [base, moved, bought] = scenarios('SO-001');
  assert.deepEqual([base, moved, bought].map(s => s.ids.length), [8, 8, 9]);
  assert.equal(moved.config.stations['CNC-R02'].socket, 'B');
  assert.equal(base.config.stations['CNC-R02'].socket, 'CNC-R02');
  assert.ok(moved.margin > 0 && moved.row.recommended && base.margin < 0);
  assert.equal(moved.row.purchaseTotal, 0);
  assert.equal(bought.row.purchaseTotal, 420);
  assert.throws(() => scenarios('MES-X'), /訂單/);
});

test('all preview counters follow simulator events, including the final operation and storage', () => {
  assert.equal(time(37230), '01:02:03');
  for (const order of Object.values(ORDERS)) {
    for (const s of scenarios(order.id)) {
      const finish = snapshot(s, s.run.durationTicks);
      assert.equal(snapshot(s, 0).steps, 0);
      assert.equal(snapshot(s, s.operations[0].end - 1).steps, 0);
      assert.equal(snapshot(s, s.operations[0].end).steps, 1);
      assert.equal(finish.steps, order.quantity * order.recipe.route.length);
      assert.equal(finish.stock.FG, order.quantity);
      assert.equal(finish.busy + finish.ready, 0);
    }
  }
});
