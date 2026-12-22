// P6-0 合成影像規格：集合互相獨立、每級的組成符合計畫 4.1、正解格式固定。畫圖（Python）不在 npm test 裡跑。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseCode } from '../src/recognition.js';
import { SPEC, entries, withSymbols } from '../services/datagen/plan.mjs';
import { validate } from './json-schema.js';

const SCHEMA = JSON.parse(readFileSync(new URL('../services/datagen/truth.v1.schema.json', import.meta.url), 'utf8'));
const count = (list, key) => list.reduce((c, x) => ({ ...c, [x[key]]: (c[x[key]] ?? 0) + 1 }), {});

test('each level covers every serial once per mark style, with materials and recipes balanced', () => {
  const dev = entries('dev');
  assert.equal(dev.length, 1000);
  assert.equal(new Set(dev.map(e => e.id)).size, 1000);
  for (const level of Object.keys(SPEC.levels)) for (const style of SPEC.styles) {
    const group = dev.filter(e => e.level === level && e.style === style);
    assert.equal(new Set(group.map(e => e.serial)).size, 100, `${level} ${style}`);
    for (const key of ['material', 'recipe']) for (const n of Object.values(count(group, key))) assert.ok(n >= 33 && n <= 34, `${level} ${style} ${key} ${n}`);
  }
  // 材質與配方不綁在一起，否則分組成績分不出原因
  assert.equal(new Set(dev.map(e => `${e.material}|${e.recipe}`)).size, 9);
});

test('sets use different seeds, repeat exactly, and acceptance stays locked until the freeze', () => {
  assert.equal(new Set(Object.values(SPEC.seeds)).size, 3);
  assert.deepEqual(entries('dev'), entries('dev'));
  const dev = new Set(entries('dev').map(e => e.seed));
  assert.equal(dev.size, 1000);
  assert.ok(entries('sample').every(e => !dev.has(e.seed)));
  assert.throws(() => entries('accept'), /凍結/);
});

test('truth records match the schema and the DataMatrix payload carries the same piece', async () => {
  const items = await withSymbols(entries('sample'));
  assert.equal(items.length, 30);
  for (const { truth, symbol } of items) {
    assert.deepEqual(validate(SCHEMA, SCHEMA, { ...truth, params: {}, image_sha256: '0'.repeat(64) }), [], truth.id);
    assert.deepEqual(parseCode(truth.code), { recipe: truth.recipe, piece: truth.piece, date: truth.date });
    assert.equal(symbol.dark.length, symbol.width * symbol.height);
    assert.equal(`${symbol.height}x${symbol.width}`, '12x26');
  }
  assert.notDeepEqual(validate(SCHEMA, SCHEMA, items[0].truth), []);
});
