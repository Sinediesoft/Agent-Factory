// 雷雕序號的字型樣板比對（計畫 D1，P4-0B 定案）。樣板是瀏覽器用 Barlow Condensed Bold 畫的 14 個字元，0 加斜線，
// 跟 src/workpiece-marking.js 的 drawSerial 同一種畫法；字元混淆時 0 畫成沒斜線的 O，所以兩者分得開。
//
// 做法：平滑後 Otsu 二值化找連通區塊 → 找高度相近、頂端對齊、間距小於 0.4 字高的三個區塊 → 逐字縮到 40 像素高，
// 墨色與底色拉到跟樣板相同，±1 像素平移取跟每個樣板最大的正規化相關。
// 平滑會把 P44、P71 這種只隔 2～3 像素的兩個字黏成一塊，所以依序試三種平滑強度，取信心值最高的一次（P6-2）。
// 每個字的信心值取兩者較低的：相關分數、領先第二名的幅度 ÷ LEAD。分不出 0 與 O 時信心值會低於門檻，不會放行。三個字取最低。
// 序號位置由微碼四角推出（serialCrop）；微碼讀不到時退回整張圖找字（readFull），字高範圍不同。
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { decodePng } from './png.js';

export const GLYPH_CHARS = 'P0123456789OIB';
export const GLYPH_DIR = new URL('./glyphs/', import.meta.url);
const TH = 40; // 比對高度
const SHIFT = 1;
const SMOOTH = [2, 1, 0]; // 切字前的平滑半徑
const LEAD = 0.035; // 領先不到這個幅度就按比例扣信心值。過 0.7 門檻要領先 0.0245：強反光下 P01 曾讀成 P91，領先 0.021
// 序號在微碼正上方：以微碼寬、高為單位、左上角為原點的範圍（P4-0B 的裁切框）
const CROP_U = [-0.05, 0.57], CROP_V = [-0.80, -0.05];
// 字高占圖高的範圍
const FULL = { minH: 0.06, maxH: 0.3 }, CROP = { minH: 0.3, maxH: 0.95 };

// type Glyphs = Record<字元, Image>
export function loadGlyphs(dir = GLYPH_DIR) {
  const files = [...GLYPH_CHARS].map(ch => [ch, readFileSync(new URL(`glyph-${ch}.png`, dir))]);
  const version = createHash('sha256').update(Buffer.concat(files.map(([, png]) => png))).digest('hex').slice(0, 12);
  return { version, glyphs: Object.fromEntries(files.map(([ch, png]) => [ch, decodePng(png)])) };
}

const grayOf = ({ width, height, data }) => {
  const g = new Float32Array(width * height);
  for (let i = 0; i < g.length; i++) g[i] = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
  return g;
};

// 雙線性取樣 src（sw×sh）的 (x0, y0, w, h) 到 ow×oh
function resize(src, sw, sh, x0, y0, w, h, ow, oh) {
  const out = new Float32Array(ow * oh);
  for (let y = 0; y < oh; y++) for (let x = 0; x < ow; x++) {
    const fx = x0 + (x + 0.5) * w / ow - 0.5, fy = y0 + (y + 0.5) * h / oh - 0.5;
    const ix = Math.max(0, Math.min(sw - 2, Math.floor(fx))), iy = Math.max(0, Math.min(sh - 2, Math.floor(fy)));
    const ax = Math.min(1, Math.max(0, fx - ix)), ay = Math.min(1, Math.max(0, fy - iy));
    out[y * ow + x] = (src[iy * sw + ix] * (1 - ax) + src[iy * sw + ix + 1] * ax) * (1 - ay)
      + (src[(iy + 1) * sw + ix] * (1 - ax) + src[(iy + 1) * sw + ix + 1] * ax) * ay;
  }
  return out;
}

function ncc(a, b) {
  let ma = 0, mb = 0;
  for (let i = 0; i < a.length; i++) { ma += a[i]; mb += b[i]; }
  ma /= a.length; mb /= b.length;
  let s = 0, sa = 0, sb = 0;
  for (let i = 0; i < a.length; i++) { const da = a[i] - ma, db = b[i] - mb; s += da * db; sa += da * da; sb += db * db; }
  return s / Math.sqrt(sa * sb || 1);
}

function otsu(g) {
  const hist = new Array(256).fill(0);
  for (const v of g) hist[Math.max(0, Math.min(255, v | 0))]++;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let wb = 0, sb = 0, best = 0, t = 128;
  for (let i = 0; i < 256; i++) {
    wb += hist[i];
    if (!wb) continue;
    const wf = g.length - wb;
    if (!wf) break;
    sb += i * hist[i];
    const v = wb * wf * (sb / wb - (sum - sb) / wf) ** 2;
    if (v > best) { best = v; t = i; }
  }
  return t;
}

function components(mask, w, h) {
  const label = new Int32Array(w * h).fill(-1), out = [], stack = [];
  for (let i = 0; i < w * h; i++) {
    if (!mask[i] || label[i] >= 0) continue;
    const c = { x0: w, y0: h, x1: 0, y1: 0, n: 0 };
    label[i] = out.length;
    stack.push(i);
    while (stack.length) {
      const j = stack.pop(), x = j % w, y = (j / w) | 0;
      c.n++;
      c.x0 = Math.min(c.x0, x); c.x1 = Math.max(c.x1, x); c.y0 = Math.min(c.y0, y); c.y1 = Math.max(c.y1, y);
      for (const k of [j - 1, j + 1, j - w, j + w])
        if (k >= 0 && k < w * h && mask[k] && label[k] < 0 && Math.abs((k % w) - x) <= 1) { label[k] = out.length; stack.push(k); }
    }
    out.push(c);
  }
  return out;
}

// 回 { readCrop(image), readFull(image) }，各回 { text, confidence, chars: [{ ch, score, box }] } 或 null（找不到三個字）
export function createSerialReader(glyphs) {
  const templates = Object.entries(glyphs).map(([ch, im]) => {
    const w = Math.round(im.width * TH / im.height);
    return { ch, w, px: resize(grayOf(im), im.width, im.height, 0, 0, im.width, im.height, w, TH) };
  });

  // g 是輕微平滑過的圖；mask 用來估這個字附近的墨色與底色
  const scoreChar = (g, mask, w, h, c) => {
    const cw = Math.round(c.cw * TH / c.ch), crop = resize(g, w, h, c.x0, c.y0, c.cw, c.ch, cw, TH), pad = Math.round(c.ch * 0.1);
    let ink = 0, inks = 0, bg = 0, bgs = 0;
    for (let y = Math.max(0, c.y0 - pad); y < Math.min(h, c.y1 + pad + 1); y++) for (let x = Math.max(0, c.x0 - pad); x < Math.min(w, c.x1 + pad + 1); x++) {
      const i = y * w + x;
      if (mask[i]) { ink += g[i]; inks++; } else { bg += g[i]; bgs++; }
    }
    ink /= inks || 1; bg /= bgs || 1;
    for (let i = 0; i < crop.length; i++) crop[i] = Math.max(0, Math.min(255, (crop[i] - ink) / Math.max(1, bg - ink) * 255));
    const scores = templates.map(t => {
      // 樣板放在比較框中間，裁切在 ±SHIFT 像素內平移取最好的位置（框邊取整的誤差對細字影響很大）
      const W = Math.max(cw, t.w) + 2 * SHIFT, H = TH + 2 * SHIFT, B = new Float32Array(W * H).fill(255);
      for (let y = 0; y < TH; y++) for (let x = 0; x < t.w; x++) B[(y + SHIFT) * W + x + ((W - t.w) >> 1)] = t.px[y * t.w + x];
      let s = -1;
      for (let dy = -SHIFT; dy <= SHIFT; dy++) for (let dx = -SHIFT; dx <= SHIFT; dx++) {
        const A = new Float32Array(W * H).fill(255);
        for (let y = 0; y < TH; y++) for (let x = 0; x < cw; x++) A[(y + SHIFT + dy) * W + x + ((W - cw) >> 1) + dx] = crop[y * cw + x];
        s = Math.max(s, ncc(A, B));
      }
      return { ch: t.ch, s };
    }).sort((p, q) => q.s - p.s);
    const lead = scores[0].s - scores[1].s;
    return { ch: scores[0].ch, score: Math.max(0, Math.min(scores[0].s, lead / LEAD)), box: { x: c.x0, y: c.y0, width: c.cw, height: c.ch } };
  };

  const smooth = (g, w, h, R) => {
    if (!R) return g;
    const out = new Float32Array(g.length);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let s = 0, n = 0;
      for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
        const yy = y + dy, xx = x + dx;
        if (yy >= 0 && xx >= 0 && yy < h && xx < w) { s += g[yy * w + xx]; n++; }
      }
      out[y * w + x] = s / n;
    }
    return out;
  };

  const read = ({ minH, maxH }) => image => {
    const { width: w, height: h } = image, g = grayOf(image), soft = smooth(g, w, h, 1);
    let best = null;
    for (const R of SMOOTH) {
      const sm = R === 1 ? soft : smooth(g, w, h, R), t = otsu(sm), mask = new Uint8Array(w * h);
      for (let i = 0; i < g.length; i++) mask[i] = sm[i] < t ? 1 : 0;
      const comps = components(mask, w, h).map(c => ({ ...c, cw: c.x1 - c.x0 + 1, ch: c.y1 - c.y0 + 1 }))
        .filter(c => c.ch > h * minH && c.ch < h * maxH && c.cw / c.ch > 0.12 && c.cw / c.ch < 1 && c.n / (c.cw * c.ch) > 0.15);
      for (const a of comps) {
        const row = comps.filter(c => Math.abs(c.ch - a.ch) < a.ch * 0.15 && Math.abs(c.y0 - a.y0) < a.ch * 0.12
          && c.x0 >= a.x0 && c.x0 - a.x0 < a.ch * 2.2).sort((p, q) => p.x0 - q.x0);
        if (row.length !== 3 || row[0] !== a || row.some((c, i) => i && c.x0 - row[i - 1].x1 > a.ch * 0.4)) continue;
        const chars = row.map(c => scoreChar(soft, mask, w, h, c));
        const confidence = Math.min(...chars.map(c => c.score));
        if (!best || confidence > best.confidence) best = { text: chars.map(c => c.ch).join(''), confidence, chars };
      }
    }
    return best;
  };
  return { readCrop: read(CROP), readFull: read(FULL) };
}

// 由微碼四角（zxing 的 position）切出序號那一塊，回 { image, toImage(x, y) }：toImage 把裁切圖的座標換回原圖
export function serialCrop(image, quad) {
  const tl = quad.topLeft, eu = { x: quad.topRight.x - tl.x, y: quad.topRight.y - tl.y }, ev = { x: quad.bottomLeft.x - tl.x, y: quad.bottomLeft.y - tl.y };
  const w = Math.round(Math.hypot(eu.x, eu.y) * (CROP_U[1] - CROP_U[0])), h = Math.round(Math.hypot(ev.x, ev.y) * (CROP_V[1] - CROP_V[0]));
  const toImage = (x, y) => {
    const u = CROP_U[0] + x / w * (CROP_U[1] - CROP_U[0]), v = CROP_V[0] + y / h * (CROP_V[1] - CROP_V[0]);
    return { x: tl.x + u * eu.x + v * ev.x, y: tl.y + u * eu.y + v * ev.y };
  };
  const out = new Uint8ClampedArray(w * h * 4).fill(255), { width: W, height: H, data } = image;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = toImage(x, y), ix = Math.floor(p.x), iy = Math.floor(p.y), ax = p.x - ix, ay = p.y - iy, o = (y * w + x) * 4;
    if (ix < 0 || iy < 0 || ix >= W - 1 || iy >= H - 1) continue; // 框外留白
    for (let c = 0; c < 3; c++) {
      const at = (xx, yy) => data[(yy * W + xx) * 4 + c];
      out[o + c] = (at(ix, iy) * (1 - ax) + at(ix + 1, iy) * ax) * (1 - ay) + (at(ix, iy + 1) * (1 - ax) + at(ix + 1, iy + 1) * ax) * ay;
    }
  }
  return { image: { width: w, height: h, data: out }, toImage };
}
