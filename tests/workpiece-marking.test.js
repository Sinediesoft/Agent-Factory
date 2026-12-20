// 工件標記（P4-1）：貼圖畫在假的 2D context 上，方塊照實點進像素，再用 Vision 服務的解碼器讀回來。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { prepareZXingModule, writeBarcode } from 'zxing-wasm/writer';
import { parseCode } from '../src/recognition.js';
import { MARK, dataMatrixSymbol, drawMark, markFootprint, markOf } from '../src/workpiece-marking.js';
import { createDecoder } from '../services/vision/decode.js';

const dist = createRequire(import.meta.url).resolve('zxing-wasm').replace(/cjs\/full\/index\.js$/, '');
await prepareZXingModule({ overrides: { wasmBinary: readFileSync(`${dist}writer/zxing_writer.wasm`).buffer }, fireImmediately: true });
const decoder = await createDecoder();

// 記下每次畫了什麼；fillRect 點進 RGBA 像素（文字不畫）
function fakeContext() {
  const { width, height } = MARK, data = new Uint8ClampedArray(width * height * 4).fill(255), calls = [];
  const g = {
    fillStyle: '#000', strokeStyle: '#000', font: '', textBaseline: '', lineWidth: 1, lineCap: '',
    fillRect(x, y, w, h) {
      calls.push(['fillRect', g.fillStyle, x, y, w, h]);
      const v = parseInt(g.fillStyle.slice(1, 3), 16);
      for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) data.fill(v, (j * width + i) * 4, (j * width + i) * 4 + 3);
    },
    fillText: (text, x, y) => calls.push(['fillText', text, x, y]),
    measureText: () => ({ width: 60, actualBoundingBoxAscent: 108 }),
    save() {}, restore() {}, beginPath() {}, moveTo() {}, lineTo() {},
    stroke: () => calls.push(['stroke']),
  };
  return { g, calls, image: { width, height, data } };
}

async function drawn(spec) {
  const mark = markOf(spec), symbol = await dataMatrixSymbol(writeBarcode, mark.code), ctx = fakeContext();
  drawMark(ctx.g, { symbol, serial: mark.serial });
  return { mark, symbol, ...ctx };
}

test('the drawn module matrix is the writer matrix, at whole-pixel modules in the bottom-left', async () => {
  const { symbol, calls, image, mark } = await drawn({ recipeCode: 'PM6', date: '20261220', piece: 'P03' });
  assert.deepEqual([symbol.height, symbol.width], [12, 26]);
  const modules = calls.filter(c => c[0] === 'fillRect' && c[1] === MARK.ink);
  const y0 = MARK.height - MARK.margin - symbol.height * MARK.module;
  const matrix = Array.from({ length: symbol.height * symbol.width }, () => 255);
  for (const [, , x, y, w, h] of modules) {
    assert.deepEqual([w, h], [MARK.module, MARK.module]);
    assert.ok(Number.isInteger(x) && Number.isInteger(y));
    matrix[(y - y0) / MARK.module * symbol.width + (x - MARK.margin) / MARK.module] = 0;
  }
  assert.deepEqual(matrix, [...symbol.data]);
  // 點出來的貼圖讀得回同一串微碼
  const read = await decoder.read(image);
  assert.equal(read.datamatrix.text, mark.code);
  assert.equal(read.datamatrix.confidence, 1);
});

test('the same piece on another day gets another code and check character', async () => {
  const a = markOf({ recipeCode: 'PM6', date: '20261220', piece: 'P03' }), b = markOf({ recipeCode: 'PM6', date: '20261221', piece: 'P03' });
  assert.deepEqual(parseCode(a.code), { recipe: 'PM6', piece: 'P03', date: '20261220' });
  assert.notEqual(a.code.at(-1), b.code.at(-1));
  assert.notEqual(a.key, b.key);
  assert.notEqual(markOf({ recipeCode: 'PC6', date: '20261220', piece: 'P03' }).code, a.code);
});

test('the serial is engraved with a slashed zero, and the confused glyphs draw a plain O instead', async () => {
  const slashed = await drawn({ recipeCode: 'PM6', date: '20261220', piece: 'P03' });
  const confused = await drawn({ recipeCode: 'PM6', date: '20261220', piece: 'P03', glyphs: 'confused' });
  const text = calls => calls.filter(c => c[0] === 'fillText').map(c => c[1]).join('');
  assert.equal(text(slashed.calls), 'P03');
  assert.equal(slashed.calls.filter(c => c[0] === 'stroke').length, 1, '0 上面一道斜線');
  assert.equal(text(confused.calls), 'PO3');
  assert.equal(confused.calls.filter(c => c[0] === 'stroke').length, 0);
  assert.equal(confused.mark.code, slashed.mark.code, '混淆只改字形，微碼照舊');
  assert.notEqual(confused.mark.key, slashed.mark.key);
});

test('the mark footprint leaves a gap between serial and symbol and a free strip on the right for machining marks', () => {
  const f = markFootprint();
  assert.ok(f.serialBottom < f.symbolTop - 0.03, '線割切痕走序號與微碼中間');
  assert.ok(f.right < 0.2 && f.right > 0.15, '右邊留一條給放電凹痕');
});
