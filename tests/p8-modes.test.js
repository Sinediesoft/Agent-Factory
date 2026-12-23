// P8-2A：三模式驗收的通過判定。全部模式都在、每組至少一項、預期檢查都有記到且都過、沒有例外才算通過；其餘一律不過。
import assert from 'node:assert/strict';
import test from 'node:test';
import { EXPECTED, verdict } from '../tools/p8-modes.mjs';

const passing = () => Object.fromEntries(Object.entries(EXPECTED).map(([group, names]) => [group, { checks: names.map(name => ({ name, ok: true })), error: null }]));
const fails = (result, pattern) => { assert.equal(result.ok, false); assert.ok(result.problems.some(p => pattern.test(p)), result.problems.join('\n')); };

test('三種模式與副本檢查都要有，每組的預期清單都不是空的', () => {
  assert.deepEqual(Object.keys(EXPECTED), ['pages', 'dev', 'private', 'copy']);
  for (const names of Object.values(EXPECTED)) assert.ok(names.length > 0);
  assert.deepEqual(verdict(passing()), { ok: true, problems: [] });
});

test('缺模式、空集合、少檢查、未登記的檢查都不過', () => {
  const missing = passing(); delete missing.dev;
  fails(verdict(missing), /^缺 dev$/);
  const empty = passing(); empty.private.checks = [];
  fails(verdict(empty), /private 沒有任何檢查/);
  const short = passing(); short.pages.checks.pop();
  fails(verdict(short), /pages 缺檢查：/);
  const extra = passing(); extra.dev.checks.push({ name: '沒寫進預期的檢查', ok: true });
  fails(verdict(extra), /dev 有未登記的檢查/);
  fails(verdict({}, { expected: {} }), /預期清單是空的/);
  fails(verdict(passing(), { expected: { ...EXPECTED, pages: [] } }), /pages 的預期清單是空的/);
});

test('任一項不過、模式內例外或整支例外都不過', () => {
  const one = passing(); one.private.checks[3].ok = false;
  fails(verdict(one), new RegExp(`private 不過：${EXPECTED.private[3]}`));
  const thrown = passing(); thrown.dev.error = 'Error: Vite 起不來\n    at dev';
  fails(verdict(thrown), /dev 執行例外：Error: Vite 起不來$/);
  fails(verdict(passing(), { error: 'Error: 瀏覽器不能執行' }), /執行例外：Error: 瀏覽器不能執行/);
});
