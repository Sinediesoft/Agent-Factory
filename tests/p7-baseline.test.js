// P7-0：固定基準。從存檔的輸入重算，工序表、設備、庫存、估價與推薦要和存檔完全相同
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildBaseline, freshInput, readBaseline } from '../tools/p7-baseline.mjs';

const { input, output } = readBaseline();

test('the frozen input still describes the shipped orders, layout and resources', () => {
  assert.deepEqual(freshInput(), input);
});

test('the frozen input replays to the same schedules, devices, stock and recommendation three times', () => {
  for (let i = 0; i < 3; i++) assert.deepEqual(buildBaseline(structuredClone(input)), output);
});

test('the three SO-001 options share one routing and hold the stated devices, stock and estimates', () => {
  const [keep, move, buy] = output.options;
  assert.deepEqual(output.options.map(o => [o.routing, o.operations.length, o.purchaseTotal]),
    [['network', 42, 0], ['network', 42, 0], ['network', 42, 420]]);
  assert.deepEqual(output.options.map(o => o.changes), [[], [{ id: 'CNC-R02', kind: 'moved' }], [{ id: 'CNC-FEAT-01', kind: 'added' }]]);
  assert.deepEqual(output.options.map(o => o.devices.length), [10, 10, 11]);
  assert.equal(move.devices.find(d => d.id === 'CNC-R02').dock, 'B');
  assert.equal(buy.stock.feature, keep.stock.feature + 1);
  const on = (o, station) => o.operations.filter(op => op[1] === station).length;
  assert.deepEqual([on(move, 'CNC-R02'), on(buy, 'CNC-R02'), on(buy, 'CNC-FEAT-01')], [6, 0, 6]);
  assert.deepEqual(output.options.map(o => o.recommended), [false, true, false]);
  assert.equal(output.legacy.routing, 'legacy');
});
