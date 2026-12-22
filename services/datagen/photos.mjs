// 公開實拍的讀碼與計分（P6-3）。生產時的 Vision 服務一張圖只取一個微碼；金屬照片一張有 2～4 個，所以評分端另外讀出全部。
// node services/datagen/photos.mjs <photos.py 的輸出資料夾>
//
// iPhone 組一張一個碼，直接用生產時的 decoder.read。金屬組用 readAll：原圖與每一種前處理都讀，合併同一位置、同一內容的結果。
// type Read = { text, via, box: Quad }；type Score = { codes: Array<{ code, read }>, misreads: string[], extra: number }
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readBarcodes } from 'zxing-wasm/reader';
import { OPTIONS, createDecoder } from '../vision/decode.js';
import { PASSES, grayImage } from '../vision/enhance.js';
import { decodePng } from '../vision/png.js';

export const PHOTOS = JSON.parse(readFileSync(new URL('./photos.v1.json', import.meta.url), 'utf8'));
const FREEZE = new URL('./freeze.json', import.meta.url);
const MAX_SYMBOLS = 16; // 固定上限，不依正解的碼數調整

const center = q => ({ x: (q.topLeft.x + q.topRight.x + q.bottomRight.x + q.bottomLeft.x) / 4, y: (q.topLeft.y + q.topRight.y + q.bottomRight.y + q.bottomLeft.y) / 4 });
const side = q => Math.min(Math.hypot(q.topRight.x - q.topLeft.x, q.topRight.y - q.topLeft.y), Math.hypot(q.bottomLeft.x - q.topLeft.x, q.bottomLeft.y - q.topLeft.y));
const samePlace = (a, b) => { const p = center(a), q = center(b); return Math.hypot(p.x - q.x, p.y - q.y) < Math.max(side(a), side(b)) / 2; };

// 同一位置、同一內容算同一個碼。同一位置讀出不同內容時兩筆都留，誤讀才不會被蓋掉
export function mergeReads(reads) {
  const out = [];
  for (const r of reads) if (!out.some(o => o.text === r.text && samePlace(o.box, r.box))) out.push(r);
  return out;
}

export async function readAll(image) {
  const reads = [], gray = grayImage(image);
  for (const [via, make] of [['raw', () => ({ data: image.data, width: image.width, height: image.height })], ...PASSES.map(([name, enhance]) => [name, () => enhance(gray)])])
    for (const r of await readBarcodes(make(), { ...OPTIONS, maxNumberOfSymbols: MAX_SYMBOLS }))
      if (r.isValid) reads.push({ text: r.text, via, box: r.position });
  return mergeReads(reads);
}

// GS1 碼的變長欄位後面有分隔字元（GS，0x1D），資料集的正解沒有記。比對時兩邊都拿掉，其他字元一律要相同
const payload = text => text.replaceAll('\x1d', '');

// 正解逐碼對一筆讀值，內容相同的兩件要讀到兩個位置才算兩個都對。不在正解裡的內容是誤讀；內容對但比正解多出來的只記數
export function scorePhoto(truth, texts) {
  const left = texts.map(payload), known = truth.map(payload);
  const codes = truth.map(code => { const i = left.indexOf(payload(code)); if (i >= 0) left.splice(i, 1); return { code, read: i >= 0 }; });
  const misreads = left.filter(t => !known.includes(t));
  return { codes, misreads, extra: left.length - misreads.length };
}

export function assertReadable(group, frozen = existsSync(FREEZE)) {
  const spec = PHOTOS.groups[group];
  if (!spec) throw new Error(`沒有這一組：${group}`);
  if (spec.use !== 'dev' && !frozen) throw new Error(`${group} 是驗收照片，凍結檔提交前不能解碼（計畫第 6 節）`);
  return spec;
}

// 影像逐張核對雜湊；張數與碼數要跟規格相同，不能少算讀不到的
export async function scoreGroup(dir, { shard = 0, shards = 1 } = {}) {
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')), spec = assertReadable(manifest.group);
  const total = manifest.images.reduce((n, m) => n + m.codes.length, 0);
  if (manifest.images.length !== spec.images || total !== spec.codes) throw new Error(`清單不完整：${manifest.images.length} 張、${total} 個碼`);
  const decoder = await createDecoder(), rows = [];
  for (const [i, m] of manifest.images.entries()) {
    if (i % shards !== shard) continue;
    const png = readFileSync(join(dir, `${m.id}.png`));
    if (createHash('sha256').update(png).digest('hex') !== m.image_sha256) throw new Error(`影像雜湊不符：${m.id}`);
    const image = decodePng(png), began = performance.now();
    let reads;
    if (spec.kind === 'iphone') { const { text, via } = (await decoder.read(image)).datamatrix; reads = text === null ? [] : [{ text, via }]; }
    else reads = await readAll(image);
    rows.push({ id: m.id, clean: m.clean, ms: performance.now() - began, via: reads.map(r => r.via), ...scorePhoto(m.codes, reads.map(r => r.text)) });
  }
  return rows;
}

export function summarize(rows) {
  const codes = rows.flatMap(r => r.codes), read = list => `${list.filter(c => c.read).length}/${list.length}`;
  const by = clean => rows.filter(r => r.clean === clean).flatMap(r => r.codes);
  return { images: rows.length, read: read(codes), ...(rows.some(r => r.clean !== null) && { clean: read(by(true)), hard: read(by(false)) }),
    misreads: rows.flatMap(r => r.misreads.map(text => ({ id: r.id, text }))), extra: rows.reduce((n, r) => n + r.extra, 0),
    contentsMissed: `${new Set(codes.filter(c => !c.read).map(c => c.code)).size}/${new Set(codes.map(c => c.code)).size}` };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) console.log(JSON.stringify(summarize(await scoreGroup(process.argv[2])), null, 1));
