import assert from 'node:assert/strict';
import test from 'node:test';
import { createBatchReceiver } from '../src/production-events.js';

const batch = { order_id: 'SO-002', production_run_id: 'prod-002', schedule_revision: 2 };
const event = (id, over = {}) => ({ event_id: id, ...batch, operation_id: 'P03-GRIND-02', type: 'mes.track_in', ...over });

test('only the current batch and schedule revision move progress, once per event id', () => {
  const receiver = createBatchReceiver(batch);
  assert.equal(receiver.receive(event('e1')), 'applied');
  assert.equal(receiver.receive(event('e1')), 'duplicate');
  assert.equal(receiver.receive(event('e2', { order_id: 'SO-001' })), 'other_batch');
  assert.equal(receiver.receive(event('e3', { production_run_id: 'prod-001' })), 'other_batch');
  assert.equal(receiver.receive(event('e4', { schedule_revision: 1 })), 'other_revision');
  assert.equal(receiver.receive(event('e5', { schedule_revision: 3 })), 'other_revision');
  assert.equal(receiver.receive(event('e6', { type: 'mes.track_out' })), 'applied');
  assert.equal(receiver.receive(event('e7', { type: 'interlock.raised' })), 'applied'); // 收下，但不算工序進度
  assert.deepEqual(receiver.progress(), { 'P03-GRIND-02': ['mes.track_in', 'mes.track_out'] });
});
