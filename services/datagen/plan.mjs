// P6 合成影像的清單（計畫 4.1）：決定每張圖印什麼，並附微碼模組矩陣。畫圖是 render.py 的事。
//   node services/datagen/plan.mjs sample > plan.json     五級各 6 張，給人看難度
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
const hash = text => createHash('sha256').update(text).digest();

// 樣圖每級挑 6 個序號，含原型讀不到的 P44、P71、P77
const SAMPLE_PIECES = [3, 44, 71, 80, 96, 77];

function entry(set, level, style, n) {
  const { seeds, materials, styles, recipes } = SPEC, l = LEVELS.indexOf(level), s = styles.indexOf(style);
  const id = `${set}-normal-${level}-${style}-${String(n).padStart(3, '0')}`, h = hash(`${seeds[set]}|${id}`);
  const piece = `P${String(n).padStart(2, '0')}`, recipe = recipes[(Math.floor(n / 3) + l) % 3];
  const date = new Date(Date.UTC(2026, 0, 1 + h.readUInt16BE(4) % 365)).toISOString().slice(0, 10).replaceAll('-', '');
  return { spec_version: SPEC.version, id, set, kind: 'normal', level, style, material: materials[(n + s + l) % 3],
    recipe, piece, date, code: pieceCode(recipe, piece, date), serial: piece, seed: h.readUInt32BE(0) };
}

export function entries(set) {
  if (set === 'sample') return LEVELS.flatMap(level => SAMPLE_PIECES.map((n, i) => ({
    ...entry(set, level, SPEC.styles[i % 2], n), material: SPEC.materials[i % 3] })));
  if (set === 'dev') return LEVELS.flatMap(level => SPEC.styles.flatMap(style =>
    Array.from({ length: SPEC.sets.per_level_style }, (_, n) => entry(set, level, style, n))));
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

if (process.argv[1] === fileURLToPath(import.meta.url))
  process.stdout.write(JSON.stringify(await withSymbols(entries(process.argv[2]))));
