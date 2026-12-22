// P6-0 合成影像規格：集合互相獨立、每級的組成符合計畫 4.1、正解格式固定。畫圖（Python）不在 npm test 裡跑。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseCode } from '../src/recognition.js';
import { SPEC, entries, withSymbols } from '../services/datagen/plan.mjs';
import { validate } from './json-schema.js';

const SCHEMA = JSON.parse(readFileSync(new URL('../services/datagen/truth.v1.schema.json', import.meta.url), 'utf8'));
const count = (list, key) => list.reduce((c, x) => ({ ...c, [x[key]]: (c[x[key]] ?? 0) + 1 }), {});

test('each level covers every serial once per mark style, with materials and recipes balanced', () => {
  const all = entries('dev'), dev = all.filter(e => e.kind === 'normal');
  assert.equal(all.length, 1600);
  assert.equal(new Set(all.map(e => e.id)).size, 1600);
  assert.equal(dev.length, 1000);
  assert.ok(dev.every(e => e.serial === e.piece));
  for (const level of Object.keys(SPEC.levels)) for (const style of SPEC.styles) {
    const group = dev.filter(e => e.level === level && e.style === style);
    assert.equal(new Set(group.map(e => e.serial)).size, 100, `${level} ${style}`);
    for (const key of ['material', 'recipe']) for (const n of Object.values(count(group, key))) assert.ok(n >= 33 && n <= 34, `${level} ${style} ${key} ${n}`);
  }
  // 材質與配方不綁在一起，否則分組成績分不出原因
  assert.equal(new Set(dev.map(e => `${e.material}|${e.recipe}`)).size, 9);
});

test('counterexamples misprint exactly one character and keep the DataMatrix payload right', () => {
  const diff = e => [0, 1, 2].filter(i => e.piece[i] !== e.serial[i]);
  const dev = entries('dev');
  for (const kind of ['confusable', 'wrong_serial']) for (const level of SPEC.sets.counter_levels) {
    const group = dev.filter(e => e.kind === kind && e.level === level);
    assert.equal(group.length, 100, `${kind} ${level}`);
    for (const key of ['material', 'recipe', 'style']) for (const n of Object.values(count(group, key))) assert.ok(n >= 30 && n <= 52, `${kind} ${level} ${key} ${n}`);
    for (const e of group) {
      assert.equal(diff(e).length, 1, e.id);
      assert.equal(parseCode(e.code).piece, e.piece);
      const [i] = diff(e), pair = e.piece[i] + e.serial[i];
      if (kind === 'confusable') assert.ok(['0O', '1I', '8B'].includes(pair), `${e.piece}→${e.serial}`);
      else assert.match(e.serial, /^P\d{2}$/);
    }
    if (kind === 'confusable') assert.deepEqual(Object.values(count(group.map(e => ({ to: e.serial[diff(e)[0]] })), 'to')).length, 3);
  }
  const near = dev.filter(e => e.kind === 'wrong_serial' && /[135678]/.test(e.piece));
  assert.ok(near.every(e => ['38', '83', '56', '65', '17', '71'].includes(e.piece[diff(e)[0]] + e.serial[diff(e)[0]])));
});

// 難度 2026-12-22 由本人看過樣圖後固定。要改就升 spec 的 version 並保留舊結果，不能為了過門檻直接放寬
test('the approved difficulty is unchanged', () => {
  const text = JSON.stringify([SPEC.version, SPEC.image, SPEC.placement, SPEC.surface, SPEC.levels]);
  assert.equal(createHash('sha256').update(text).digest('hex').slice(0, 16), '1e1cb9971d653220');
});

test('the generator never touches the reader under test', () => {
  for (const file of ['plan.mjs', 'render.py']) {
    const code = readFileSync(new URL(`../services/datagen/${file}`, import.meta.url), 'utf8').split('\n').filter(l => /^\s*(import|from)\b|require\(|readFileSync\(/.test(l));
    assert.ok(code.length && code.every(l => !l.includes('vision')), file);
  }
});

test('sets use different seeds, repeat exactly, and acceptance stays locked until the freeze', () => {
  assert.equal(new Set(Object.values(SPEC.seeds)).size, 3);
  assert.deepEqual(entries('dev'), entries('dev'));
  const dev = new Set(entries('dev').map(e => e.seed));
  assert.equal(dev.size, 1600);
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
