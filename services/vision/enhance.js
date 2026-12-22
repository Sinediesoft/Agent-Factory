// 微碼前處理（P6-2）：金屬底紋會打斷模組，點刻微碼的圓點彼此不相連，zxing 直接讀原圖會找不到。
// 順序依開發集的讀取率排，每一種都從同一張灰階圖開始。只給 decode.js 找微碼用，序號仍讀原圖。
//   grow：平滑後把暗處往外擴 2 像素，讓圓點連起來
//   grow-soft：擴 3 像素再平滑，補圓點較小、間隙較大的
//   smooth：只平滑，處理實心微碼上的顆粒與刀紋
//   local：跟附近的平均亮度比較後二值化，處理反光造成的明暗不均；再擴 1 像素
// type Gray = { width, height, px: Float32Array }；每一種回 zxing 吃的 { width, height, data: RGBA }

export function grayImage({ width, height, data }) {
  const px = new Float32Array(width * height);
  for (let i = 0; i < px.length; i++) px[i] = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
  return { width, height, px };
}

// 對每一列、再對每一行做同一件事
function separable({ width: w, height: h, px }, line) {
  const mid = new Float32Array(px.length), out = new Float32Array(px.length);
  for (let y = 0; y < h; y++) line(px, mid, y * w, 1, w);
  for (let x = 0; x < w; x++) line(mid, out, x, w, h);
  return { width: w, height: h, px: out };
}

const mean = (g, r) => separable(g, (src, dst, start, step, n) => {
  let sum = 0, count = 0;
  for (let i = 0; i < Math.min(r, n); i++) { sum += src[start + i * step]; count++; }
  for (let i = 0; i < n; i++) {
    if (i + r < n) { sum += src[start + (i + r) * step]; count++; }
    if (i - r - 1 >= 0) { sum -= src[start + (i - r - 1) * step]; count--; }
    dst[start + i * step] = sum / count;
  }
});

const darkest = (g, r) => separable(g, (src, dst, start, step, n) => {
  for (let i = 0; i < n; i++) {
    let v = 255;
    for (let k = Math.max(0, i - r); k <= Math.min(n - 1, i + r); k++) v = Math.min(v, src[start + k * step]);
    dst[start + i * step] = v;
  }
});

function darkerThanAround(g, r, by) {
  const around = mean(g, r).px;
  return { ...g, px: g.px.map((v, i) => v < around[i] - by ? 0 : 255) };
}

function rgba({ width, height, px }) {
  const data = new Uint8ClampedArray(px.length * 4).fill(255);
  for (let i = 0; i < px.length; i++) data[i * 4] = data[i * 4 + 1] = data[i * 4 + 2] = px[i];
  return { width, height, data };
}

export const PASSES = Object.freeze([
  ['grow', g => rgba(darkest(mean(g, 2), 2))],
  ['grow-soft', g => rgba(mean(darkest(mean(g, 2), 3), 2))],
  ['smooth', g => rgba(mean(g, 3))],
  ['local', g => rgba(darkest(darkerThanAround(mean(g, 2), 30, 8), 1))],
]);
