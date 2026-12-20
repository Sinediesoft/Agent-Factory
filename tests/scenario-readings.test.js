import assert from 'node:assert/strict';
import test from 'node:test';
import { ORDERS } from '../src/config.js';
import { factoryConfig, restoreFactoryLayout } from '../src/factory-layout.js';
import { operationsOf } from '../src/production-run.js';
import { judge } from '../src/recognition.js';
import { BASELINE, PRESETS, actualPiece, degradeFor, delayFor, missingTargets, presetScenario, readingFor, textureFor } from '../src/scenario-readings.js';
import { buildSimulation } from '../src/sim.js';

const opsOf = orderId => operationsOf(buildSimulation(factoryConfig(restoreFactoryLayout(null), ORDERS[orderId])));
const so1 = opsOf('SO-001');
const p03 = step => so1.find(op => op.piece === 'P03' && op.step === step);
const read = (scenario, operation, attempt = 1, replaced = false) =>
  readingFor({ scenario, operation, attempt, code: 'PM6', date: '20261219', replaced });
const verdict = (reading, operation) => judge(reading, { code: 'PM6', piece: operation.piece, date: '20261219' });
const one = (kind, extra = {}) => ({ name: kind, seed: 7, inject: [{ at: { step: 'GRIND', piece: 'P03' }, kind, ...extra }] });

test('the same seed gives the same readings, and baseline readings all match', () => {
  for (const op of so1) {
    assert.deepEqual(read(BASELINE, op), read(BASELINE, op));
    assert.equal(verdict(read(BASELINE, op), op).result, 'match', op.id);
    assert.equal(verdict(read({ ...BASELINE, seed: 99 }, op), op).result, 'match', op.id);
  }
  const confidences = seed => so1.map(op => read({ ...BASELINE, seed }, op).datamatrix.confidence).join();
  assert.notEqual(confidences(1), confidences(99));
});

test('an injection affects only its step and piece, and only as many reads as it says', () => {
  const grind = p03('GRIND'), wire = p03('WIRE');
  const once = one('unreadable'), thrice = one('unreadable', { times: 3 });
  assert.equal(verdict(read(once, grind, 1), grind).result, 'unreadable');
  assert.equal(verdict(read(once, grind, 2), grind).result, 'match');
  assert.deepEqual([1, 2, 3, 4].map(n => verdict(read(thrice, grind, n), grind).result),
    ['unreadable', 'unreadable', 'unreadable', 'match']);
  assert.equal(verdict(read(once, wire, 1), wire).result, 'match');
  const ocrOnly = read(one('unreadable', { target: 'ocr' }), grind);
  assert.equal(ocrOnly.ocr.text, null);
  assert.ok(ocrOnly.datamatrix.text);
  assert.equal(verdict(read(one('low_confidence'), grind), grind).result, 'low_confidence');
  assert.equal(verdict(read(one('ocr_confusion'), grind), grind).result, 'unreadable');
  assert.equal(read(one('ocr_confusion'), grind).ocr.text, 'PO3');
});

test('a swapped piece reads as the other piece until it is replaced', () => {
  const grind = p03('GRIND'), swap = one('swap', { actual_piece: 'P04' });
  assert.equal(actualPiece(swap, grind), 'P04');
  for (const attempt of [1, 2, 3]) {
    const out = verdict(read(swap, grind, attempt), grind);
    assert.equal(out.result, 'mismatch');
    assert.deepEqual(out.read, { datamatrix: 'P04', ocr: 'P04' });
  }
  assert.equal(verdict(read(swap, grind, 4, true), grind).result, 'match');
});

test('targets are steps and pieces resolved per batch, and missing ones are reported', () => {
  const wire = { name: 'swap-at-wire', seed: 42, inject: [{ at: { step: 'WIRE', piece: 'P03' }, kind: 'swap', actual_piece: 'P04' }] };
  assert.deepEqual(missingTargets(wire, so1), []);
  assert.deepEqual(missingTargets(wire, opsOf('SO-002')), [{ step: 'WIRE', piece: 'P03' }]);
  assert.deepEqual(missingTargets(one('swap', { actual_piece: 'P04' }), opsOf('SO-002')), []);
});

// CR-06：同一工件同一道疊加多種注入，結果與注入順序無關；讀不到優先，字元混淆只作用在讀得到的字串
test('stacked injections give the same reading in any order, and unreadable wins over the others', () => {
  const grind = p03('GRIND'), at = { step: 'GRIND', piece: 'P03' };
  const orders = list => list.length < 2 ? [list] : list.flatMap((x, i) => orders(list.filter((_, j) => j !== i)).map(rest => [x, ...rest]));
  const kinds = ['unreadable', 'ocr_confusion', 'low_confidence'];
  for (const target of [undefined, 'ocr', 'datamatrix']) {
    for (const attempt of [1, 2, 3]) {
      const readings = orders(kinds).map(list => {
        const scenario = { name: 'stack', seed: 5, inject: list.map(kind => ({ at, kind, times: kind === 'unreadable' ? 1 : 2,
          ...(kind === 'unreadable' && target && { target }) })) };
        return read(scenario, grind, attempt);
      });
      for (const r of readings) assert.deepEqual(r, readings[0], `${target} ${attempt}`);
      const [r] = readings, result = verdict(r, grind).result;
      if (attempt === 1 && target !== 'datamatrix') assert.deepEqual(r.ocr, { text: null, confidence: 0 });
      if (attempt === 1 && target !== 'ocr') assert.deepEqual(r.datamatrix, { text: null, confidence: 0 });
      if (attempt === 1 && target === 'datamatrix') assert.equal(r.ocr.text, 'PO3', '另一欄照樣混淆');
      if (attempt === 1) assert.equal(result, 'unreadable');
      if (attempt === 2) assert.equal(r.ocr.text, 'PO3', '讀不到只注入 1 次，第 2 次只剩混淆與低信心');
      if (attempt === 3) assert.equal(result, 'match');
    }
  }
});

// P4：讀值類注入改成給 Vision 服務的劣化與 3D 貼圖指令，次數語意跟假讀值一樣
test('degradeFor and textureFor follow the same attempt counts as the readings', () => {
  const grind = p03('GRIND'), wire = p03('WIRE');
  assert.equal(degradeFor(BASELINE, grind, 1), null);
  const thrice = one('unreadable', { times: 3 });
  assert.deepEqual([1, 2, 3, 4].map(n => degradeFor(thrice, grind, n)?.ops), [
    ...Array(3).fill([{ kind: 'occlude', target: 'datamatrix' }, { kind: 'occlude', target: 'ocr' }]), undefined]);
  assert.equal(degradeFor(thrice, wire, 1), null);
  assert.deepEqual(degradeFor(one('unreadable', { target: 'ocr' }), grind, 1).ops, [{ kind: 'occlude', target: 'ocr' }]);
  // 低信心只做微碼（D4），target 寫 ocr 也一樣
  for (const target of [undefined, 'ocr']) assert.deepEqual(degradeFor(one('low_confidence', { target }), grind, 1).ops,
    [{ kind: 'glare', target: 'datamatrix' }]);
  assert.deepEqual(degradeFor({ ...one('unreadable', { target: 'datamatrix' }),
    inject: [...one('unreadable', { target: 'datamatrix' }).inject, ...one('low_confidence').inject] }, grind, 1).ops,
  [{ kind: 'glare', target: 'datamatrix' }, { kind: 'occlude', target: 'datamatrix' }], '遮擋排在反光後面');
  assert.equal(degradeFor(thrice, grind, 1).seed, degradeFor(thrice, grind, 1).seed);
  assert.notEqual(degradeFor(thrice, grind, 1).seed, degradeFor(thrice, grind, 2).seed);

  const confusion = one('ocr_confusion');
  assert.deepEqual(textureFor(confusion, grind, { attempt: 1 }), { piece: 'P03', glyphs: 'confused' });
  assert.deepEqual(textureFor(confusion, grind, { attempt: 2 }), { piece: 'P03', glyphs: 'slashed' });
  assert.deepEqual(textureFor(confusion, grind), { piece: 'P03', glyphs: 'slashed' }, '畫面平常的樣子不混淆');
  const swap = one('swap', { actual_piece: 'P04' });
  assert.deepEqual(textureFor(swap, grind, { attempt: 2 }), { piece: 'P04', glyphs: 'slashed' });
  assert.deepEqual(textureFor(swap, grind, { replaced: true }), { piece: 'P03', glyphs: 'slashed' });
  assert.deepEqual(textureFor(swap, wire), { piece: 'P03', glyphs: 'slashed' });
});

test('the vision delay preset delays only the first read of its target and changes no reading', () => {
  const ops = opsOf('SO-002'), scenario = presetScenario('vision_delay', ops);
  assert.ok(PRESETS.some(p => p.name === 'vision_delay' && p.label === '辨識延遲'));
  assert.deepEqual(missingTargets(scenario, ops), []);
  const target = ops.find(op => op.step === scenario.inject[0].at.step && op.piece === scenario.inject[0].at.piece);
  assert.equal(delayFor(scenario, target, 1), 1500);
  assert.equal(delayFor(scenario, target, 2), 0);
  assert.ok(ops.filter(op => op !== target).every(op => delayFor(scenario, op, 1) === 0));
  assert.equal(degradeFor(scenario, target, 1), null);
  assert.deepEqual(read(scenario, target), read(BASELINE, target));
});
