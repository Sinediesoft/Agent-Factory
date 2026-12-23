// 一張截圖 → 讀值（計畫 D1、D2）。微碼用 zxing-wasm，信心值是 zxing 回的「未使用的糾錯餘量」UEC（0～1，壞 k 個碼字＝1 − k/7）；
// 序號用 serial.js 的字型樣板，位置由微碼四角推出，微碼讀不到才退回整張圖找字。判定交給 src/recognition.js 的 judge。
//
// 原圖解不出微碼時，依固定順序試 enhance.js 的前處理（P6-2），用了哪一種記在 via。原圖解得出就用原圖的結果，信心值不會被前處理墊高。
//
// type Quad = { topLeft, topRight, bottomRight, bottomLeft }，各是 { x, y } 像素座標；type Rect = { x, y, width, height }
// read(image) 回：
//   datamatrix: { text, confidence, via?: 'raw' | 前處理名稱, box?: Quad, size?: '12x26' }（size 是列×行模組數，劣化用來找模組）
//   ocr: { text, confidence, box?: Rect, chars?: Array<{ ch, score, box: Rect }> }
//   timing: { datamatrix, ocr }（毫秒）
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader';
import { PASSES, grayImage } from './enhance.js';
import { createSerialReader, loadGlyphs, serialCrop } from './serial.js';

const ZXING_DIST = new URL('../../', pathToFileURL(createRequire(import.meta.url).resolve('zxing-wasm'))); // dist/cjs/full/index.js → dist/
const ZXING_VERSION = JSON.parse(readFileSync(new URL('../package.json', ZXING_DIST), 'utf8')).version;
let ready;
const zxingReady = () => ready ??= prepareZXingModule({
  overrides: { wasmBinary: readFileSync(new URL('reader/zxing_reader.wasm', ZXING_DIST)).buffer }, fireImmediately: true });

const round = v => Math.round(v * 10) / 10;
const bounds = points => {
  const xs = points.map(p => p.x), ys = points.map(p => p.y), x = Math.min(...xs), y = Math.min(...ys);
  return { x: round(x), y: round(y), width: round(Math.max(...xs) - x), height: round(Math.max(...ys) - y) };
};
const corners = ({ x, y, width, height }) => [{ x, y }, { x: x + width, y }, { x, y: y + height }, { x: x + width, y: y + height }];

// Plain：回微碼的原始內容。預設的 HRI 會替 GS1 碼加上括號，內容就跟印的不一樣（P6-3）
export const OPTIONS = { formats: ['DataMatrix'], tryHarder: true, maxNumberOfSymbols: 1, textMode: 'Plain' };

async function readDataMatrix(image) {
  const attempt = async im => { const [r] = await readBarcodes(im, OPTIONS); return r?.isValid ? r : null; };
  let r = await attempt({ data: image.data, width: image.width, height: image.height }), via = 'raw';
  if (!r) {
    const gray = grayImage(image);
    for (const [name, enhance] of PASSES) if ((r = await attempt(enhance(gray)))) { via = name; break; }
  }
  if (!r) return { text: null, confidence: 0 };
  const extra = JSON.parse(r.extra || '{}');
  const box = Object.fromEntries(['topLeft', 'topRight', 'bottomRight', 'bottomLeft'].map(k => [k, { x: r.position[k].x, y: r.position[k].y }]));
  // UEC 是 zxing 對 DataMatrix 回的糾錯餘量；拿不到就當 0（低信心），不當成讀得很好
  return { text: r.text, confidence: typeof extra.UEC === 'number' ? extra.UEC : 0, via, box, size: extra.Version };
}

export async function createDecoder({ glyphs = loadGlyphs() } = {}) {
  await zxingReady();
  const serial = createSerialReader(glyphs.glyphs);
  return {
    version: { decoder: `zxing-wasm ${ZXING_VERSION}`, glyphs: glyphs.version },
    async read(image) {
      let t = performance.now();
      const datamatrix = await readDataMatrix(image);
      const timing = { datamatrix: performance.now() - t };
      t = performance.now();
      let found = null, toImage = (x, y) => ({ x, y });
      if (datamatrix.box) {
        const crop = serialCrop(image, datamatrix.box);
        found = serial.readCrop(crop.image);
        toImage = crop.toImage;
      } else found = serial.readFull(image);
      timing.ocr = performance.now() - t;
      const chars = found?.chars.map(c => ({ ch: c.ch, score: c.score, box: bounds(corners(c.box).map(p => toImage(p.x, p.y))) }));
      const ocr = found ? { text: found.text, confidence: found.confidence, box: bounds(chars.flatMap(c => corners(c.box))), chars }
        : { text: null, confidence: 0 };
      return { datamatrix, ocr, timing };
    },
  };
}
