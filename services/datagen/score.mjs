// P6 計分（計畫第 5 節）。只吃讀值與正解，不解碼、不讀檔，所以可以用手算的小樣本核對。
// type Row = Truth & { reading: { datamatrix: { text, confidence, via? }, ocr: { text, confidence } }, ms }，Truth 見 truth.v1.schema.json
// type Rate = { k, n }
import { judge } from '../../src/recognition.js';
import { SPEC } from './plan.mjs';

export const GATES = Object.freeze({ levels: ['L0', 'L1', 'L2'], datamatrix: 0.99, serial: 0.97 });
export const PAIR_KINDS = ['wrong_piece', 'wrong_batch', 'confusable', 'wrong_serial'];

const own = t => ({ code: t.recipe, piece: t.piece, date: t.date });
// 換派工的反例（計畫 4.2）：由正解的 seed 決定換成什麼，不看讀值
export function wrongDispatch(t) {
  const piece = `P${String((Number(t.piece.slice(1)) + 1 + t.seed % 99) % 100).padStart(2, '0')}`;
  const recipes = SPEC.recipes.filter(r => r !== t.recipe), step = 1 + (t.seed >>> 8) % 28;
  const date = new Date(Date.UTC(+t.date.slice(0, 4), +t.date.slice(4, 6) - 1, +t.date.slice(6) + step)).toISOString().slice(0, 10).replaceAll('-', '');
  return { wrong_piece: { ...own(t), piece }, wrong_batch: t.seed % 2 ? { ...own(t), code: recipes[(t.seed >>> 4) % recipes.length] } : { ...own(t), date } };
}

// Wilson 95% 信賴區間
export function interval({ k, n }) {
  if (!n) return [0, 1];
  const z = 1.959964, p = k / n, d = 1 + z * z / n, mid = (p + z * z / (2 * n)) / d, half = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d;
  return [Math.max(0, mid - half), Math.min(1, mid + half)];
}
// n 次中 0 次時的單邊 95% 上限
export const zeroUpper = n => 1 - 0.05 ** (1 / n);

const rate = (rows, ok) => ({ k: rows.filter(ok).length, n: rows.length });
const dmRight = r => r.reading.datamatrix.text === r.code, serialRight = r => r.reading.ocr.text === r.serial;
const cell = rows => ({ datamatrix: rate(rows, dmRight), serial: rate(rows, serialRight), released: rate(rows, r => judge(r.reading, own(r)).result === 'match') });
const pass = ({ k, n }, gate) => n > 0 && k >= Math.ceil(n * gate - 1e-9);

export function scoreSynthetic(rows) {
  const normal = rows.filter(r => r.kind === 'normal'), low = normal.filter(r => GATES.levels.includes(r.level));
  const group = (list, keys) => {
    const out = new Map();
    for (const r of list) { const id = keys.map(k => r[k]).join('|'); out.set(id, [...(out.get(id) ?? []), r]); }
    return [...out].map(([id, g]) => ({ ...Object.fromEntries(id.split('|').map((v, i) => [keys[i], v])), ...cell(g) }));
  };
  const pairs = Object.fromEntries(PAIR_KINDS.map(k => [k, { n: 0, caught: 0, refused: 0, released: 0 }])), failures = [];
  const pair = (kind, r, expected) => {
    const { result } = judge(r.reading, expected), p = pairs[kind];
    p.n++; p[result === 'match' ? 'released' : result === 'mismatch' ? 'caught' : 'refused']++;
    if (result === 'match') failures.push({ id: r.id, type: 'false_release', kind, expected: `${expected.code}-${expected.piece}-${expected.date}`, printed: r.serial, read: r.reading.ocr.text });
  };
  for (const r of rows) {
    if (r.kind === 'normal') for (const [kind, expected] of Object.entries(wrongDispatch(r))) pair(kind, r, expected);
    else pair(r.kind, r, own(r));
    const { datamatrix: dm, ocr } = r.reading;
    if (!dmRight(r)) failures.push({ id: r.id, type: dm.text === null ? 'datamatrix_missed' : 'datamatrix_misread', expected: r.code, read: dm.text });
    if (!serialRight(r)) failures.push({ id: r.id, type: ocr.text === null ? 'serial_missed' : 'serial_misread', expected: r.serial, read: ocr.text });
  }
  const total = cell(low);
  return {
    images: { normal: normal.length, counter: rows.length - normal.length }, total,
    byLevel: group(normal, ['level', 'style']), byMaterial: group(low, ['material', 'style']), pairs, failures,
    gates: { datamatrix: pass(total.datamatrix, GATES.datamatrix), serial: pass(total.serial, GATES.serial),
      falseRelease: PAIR_KINDS.every(k => pairs[k].n > 0 && pairs[k].released === 0) },
  };
}

// 對照欄：另一個引擎只讀序號。asExpected 是反例被讀成派工的序號，也就是單靠它會放行的張數
export function scoreOcr(rows, texts) {
  const low = rows.filter(r => r.kind === 'normal' && GATES.levels.includes(r.level)), of = k => rows.filter(r => r.kind === k);
  const read = r => r.reading.datamatrix.text === null ? null : texts[r.id]?.text; // 微碼讀不到就沒有裁切圖
  const asExpected = k => rate(of(k), r => read(r) === r.piece);
  return { serial: rate(low, r => read(r) === r.serial), confusable: asExpected('confusable'), wrong_serial: asExpected('wrong_serial') };
}
