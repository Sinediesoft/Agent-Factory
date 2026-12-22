// P6 合成影像的清單（計畫 4.1）：決定每張圖印什麼，並附微碼模組矩陣。畫圖是 render.py 的事。
//   node services/datagen/plan.mjs sample > plan.json     五級各 6 張，給人看難度
//   node services/datagen/plan.mjs dev > plan.json        開發集：正常 1,000 張、反例 600 張
//   node services/datagen/plan.mjs accept > plan.json     驗收集：格式同開發集，種子不同。凍結檔提交後才能產生
// 正解在這裡就定了，不引用 services/vision，也不看任何讀值。同一個集合名稱每次輸出相同。
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { prepareZXingModule, writeBarcode } from 'zxing-wasm/writer';
import { pieceCode } from '../../src/recognition.js';
import { dataMatrixSymbol } from '../../src/workpiece-marking.js';

export const SPEC = JSON.parse(readFileSync(new URL('./spec.v1.json', import.meta.url), 'utf8'));
const LEVELS = Object.keys(SPEC.levels);
if (new Set(Object.values(SPEC.seeds)).size !== Object.keys(SPEC.seeds).length) throw new Error('spec.v1.json 的集合種子不能相同');
const hash = text => createHash('sha256').update(text).digest();

// 樣圖每級挑 6 個序號，含原型讀不到的 P44、P71、P77
const SAMPLE_PIECES = [3, 44, 71, 80, 96, 77];

// 反例（計畫 4.2）：微碼與派工正確，只有表面印錯一個字
//   confusable：換成形狀相近的字母，P03 印成 PO3
//   wrong_serial：換成別的合法序號，優先用容易看錯的數字，P03 印成 P08
const LETTER = { 0: 'O', 1: 'I', 8: 'B' }, NEAR = { 3: '8', 8: '3', 5: '6', 6: '5', 1: '7', 7: '1' };
const swapAt = (piece, i, ch) => piece.slice(0, i) + ch + piece.slice(i + 1);
const positions = (piece, map) => [1, 2].filter(i => map[piece[i]]);
function misprint(kind, piece, h) {
  const map = kind === 'confusable' ? LETTER : NEAR, at = positions(piece, map);
  if (at.length) { const i = at[h[8] % at.length]; return swapAt(piece, i, map[piece[i]]); }
  const i = 1 + h[8] % 2; // wrong_serial 而兩位數都沒有相近的數字：換成任一個不同的數字
  return swapAt(piece, i, String((Number(piece[i]) + 1 + h[9] % 9) % 10));
}

// 相似字元只能用含 0、1、8 的序號：三個字輪流，每級錯開起點。其他種類是 P00～P99 各一張
const ALL = Array.from({ length: 100 }, (_, n) => `P${String(n).padStart(2, '0')}`);
const WITH = Object.keys(LETTER).map(digit => ALL.filter(p => p.includes(digit)));
const pieceFor = (kind, n, l) => kind !== 'confusable' ? ALL[n] : WITH[n % 3][(Math.floor(n / 3) + l * 7) % WITH[n % 3].length];

function entry(set, level, style, n, kind = 'normal') {
  const { seeds, materials, styles, recipes } = SPEC, l = LEVELS.indexOf(level), s = styles.indexOf(style);
  const id = `${set}-${kind}-${level}-${style}-${String(n).padStart(3, '0')}`, h = hash(`${seeds[set]}|${id}`);
  const piece = pieceFor(kind, n, l), recipe = recipes[(Math.floor(n / 3) + l) % 3];
  const date = new Date(Date.UTC(2026, 0, 1 + h.readUInt16BE(4) % 365)).toISOString().slice(0, 10).replaceAll('-', '');
  return { spec_version: SPEC.version, id, set, kind, level, style, material: materials[(n + s + l) % 3],
    recipe, piece, date, code: pieceCode(recipe, piece, date), serial: kind === 'normal' ? piece : misprint(kind, piece, h), seed: h.readUInt32BE(0) };
}

export function entries(set, { frozen = false } = {}) {
  if (set === 'sample') return LEVELS.flatMap(level => SAMPLE_PIECES.map((n, i) => ({
    ...entry(set, level, SPEC.styles[i % 2], n), material: SPEC.materials[i % 3] })));
  if (set === 'dev' || (set === 'accept' && frozen)) {
    const { per_level_style, counter_levels, counter_per_level_kind } = SPEC.sets, range = length => Array.from({ length }, (_, n) => n);
    return [
      ...LEVELS.flatMap(level => SPEC.styles.flatMap(style => range(per_level_style).map(n => entry(set, level, style, n)))),
      ...['confusable', 'wrong_serial'].flatMap(kind => counter_levels.flatMap(level =>
        range(counter_per_level_kind).map(n => entry(set, level, SPEC.styles[Math.floor(n / 3) % 2], n, kind)))),
    ];
  }
  throw new Error(set === 'accept' ? '驗收集要等凍結檔提交後才能產生（計畫第 6 節）' : `沒有這個集合：${set}`);
}

export async function withSymbols(list) {
  const dist = createRequire(import.meta.url).resolve('zxing-wasm').replace(/cjs\/full\/index\.js$/, '');
  await prepareZXingModule({ overrides: { wasmBinary: readFileSync(`${dist}writer/zxing_writer.wasm`).buffer }, fireImmediately: true });
  const out = [];
  for (const truth of list) {
    const { width, height, data } = await dataMatrixSymbol(writeBarcode, truth.code);
    out.push({ truth, symbol: { width, height, dark: Array.from(data, v => v === 0 ? 1 : 0) } });
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const set = process.argv[2];
  if (set === 'accept') (await import('./freeze.mjs')).assertFrozen();
  process.stdout.write(JSON.stringify(await withSymbols(entries(set, { frozen: set === 'accept' }))));
}
