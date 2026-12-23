// P8-1A 在重構前固定舊帳本的 ID 格式。預期字串獨立於產生 ID 的程式。
import assert from 'node:assert/strict';
import test from 'node:test';
import { makeEvent } from '../src/production-run.js';

const operation_id = 'P03-WIRE-03';
const cases = [
  ['recognition.completed', 1, { operation_id, attempt: 1 }, 'prod-20261219-001:P03-WIRE-03:recognition:1'],
  ['recognition.completed', 1, { operation_id, attempt: 2 }, 'prod-20261219-001:P03-WIRE-03:recognition:2'],
  ['mes.track_in', 1, { operation_id }, 'prod-20261219-001:P03-WIRE-03:track_in'],
  ['mes.track_in', 2, { operation_id }, 'prod-20261219-001:P03-WIRE-03:track_in'],
  ['mes.track_out', 1, { operation_id }, 'prod-20261219-001:P03-WIRE-03:track_out'],
  ['mes.track_out', 2, { operation_id }, 'prod-20261219-001:P03-WIRE-03:track_out'],
  ['schedule.published', 1, { schedule_revision: 1 }, 'prod-20261219-001:schedule:1'],
  ['schedule.published', 2, { schedule_revision: 2 }, 'prod-20261219-001:schedule:2'],
  ['production.started', 1, {}, 'prod-20261219-001:production.started:12'],
];

for (const [type, revision, fields, expected] of cases) {
  test(`P8-1A ${type} r${revision} keeps the stored ID ${expected}`, () => {
    const revisions = revision === 1 ? [{ revision: 1 }] : [{ revision: 1 }, { revision: 2 }];
    const run = { id: 'prod-20261219-001', orderId: 'SO-001', revisions };
    const event = makeEvent(run, 12, type, { sim_tick: 0, ...fields });
    assert.equal(event.event_id, expected);
    assert.equal(event.schedule_revision, revision);
  });
}
