// 截圖劣化（計畫 D4、P4-0 實測基準）。由 Vision 服務依批次快照的情境套在「這一次」截圖上，瀏覽器不能指定。
// 位置取自同一張乾淨截圖的讀值（微碼四角、每個字的框），所以污漬與反光一定落在標記上。同一個 seed 結果相同。
//   occlude datamatrix：符號中央 35% 面積蓋灰色污漬 → 讀不到，字元不受影響
//   occlude ocr：中間那個字整塊蓋淺色污漬 → 只剩兩個字，讀不到，微碼不受影響
//   glare datamatrix：4 個約一個模組大的反光點打在符號內部的暗模組上，彼此相隔 3 格以上 → 還解得出，UEC 約 0.43（低信心）
//   blur、noise：整張圖方框模糊、雜訊（劣化等級 L1 用，情境不會產生）
// spec 是 src/scenario-readings.js 的 DegradeSpec：{ seed, ops: [{ kind, target?, radius?, sigma? }] }

function random(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), s | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

// 微碼的平行四邊形座標：(u, v) ∈ [0,1]² 對應符號內的位置
function frame(quad) {
  const o = quad.topLeft, eu = { x: quad.topRight.x - o.x, y: quad.topRight.y - o.y }, ev = { x: quad.bottomLeft.x - o.x, y: quad.bottomLeft.y - o.y };
  const det = eu.x * ev.y - eu.y * ev.x;
  return {
    at: (u, v) => ({ x: o.x + u * eu.x + v * ev.x, y: o.y + u * eu.y + v * ev.y }),
    uv: (x, y) => ({ u: ((x - o.x) * ev.y - (y - o.y) * ev.x) / det, v: ((y - o.y) * eu.x - (x - o.x) * eu.y) / det }),
    bounds: () => {
      const pts = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([u, v]) => ({ x: o.x + u * eu.x + v * ev.x, y: o.y + u * eu.y + v * ev.y }));
      return { x0: Math.min(...pts.map(p => p.x)), x1: Math.max(...pts.map(p => p.x)), y0: Math.min(...pts.map(p => p.y)), y1: Math.max(...pts.map(p => p.y)) };
    },
  };
}

function forPixels(im, { x0, y0, x1, y1 }, fn) {
  for (let y = Math.max(0, Math.floor(y0)); y < Math.min(im.height, Math.ceil(y1)); y++)
    for (let x = Math.max(0, Math.floor(x0)); x < Math.min(im.width, Math.ceil(x1)); x++) fn(x, y, (y * im.width + x) * 4);
}
const lum = (im, x, y) => { const o = ((y | 0) * im.width + (x | 0)) * 4; return im.data[o] * 0.3 + im.data[o + 1] * 0.59 + im.data[o + 2] * 0.11; };

function occludeSymbol(im, quad, rand, frac = 0.35) {
  const f = frame(quad), half = Math.sqrt(frac) / 2;
  forPixels(im, f.bounds(), (x, y, o) => {
    const { u, v } = f.uv(x + 0.5, y + 0.5);
    if (Math.abs(u - 0.5) > half || Math.abs(v - 0.5) > half) return;
    const g = 120 + rand() * 30;
    im.data[o] = g; im.data[o + 1] = g * 0.95; im.data[o + 2] = g * 0.85;
  });
}

function occludeChar(im, box, rand, grow = Math.sqrt(1.6)) {
  const w = box.width * grow, h = box.height * grow, x0 = box.x + (box.width - w) / 2, y0 = box.y + (box.height - h) / 2;
  forPixels(im, { x0, y0, x1: x0 + w, y1: y0 + h }, (x, y, o) => {
    const g = 205 + rand() * 25;
    im.data[o] = g; im.data[o + 1] = g * 0.95; im.data[o + 2] = g * 0.85;
  });
}

function glareDots(im, quad, size, rand, count = 4) {
  const [rows, cols] = (size ?? '12x26').split('x').map(Number), f = frame(quad), center = (c, r) => f.at((c + 0.5) / cols, (r + 0.5) / rows);
  const dark = [];
  for (let r = 2; r < rows - 2; r++) for (let c = 2; c < cols - 2; c++) { const p = center(c, r); if (lum(im, p.x, p.y) < 110) dark.push([c, r]); }
  const picked = [];
  while (picked.length < count && dark.length) {
    const [c, r] = dark.splice(Math.floor(rand() * dark.length), 1)[0];
    if (picked.every(([pc, pr]) => Math.abs(pc - c) + Math.abs(pr - r) > 3)) picked.push([c, r]);
  }
  const { x0, x1, y0, y1 } = f.bounds(), rad = Math.max((x1 - x0) / cols, (y1 - y0) / rows) * 0.75;
  for (const [c, r] of picked) {
    const p = center(c, r);
    forPixels(im, { x0: p.x - rad, y0: p.y - rad, x1: p.x + rad + 1, y1: p.y + rad + 1 }, (x, y, o) => {
      const d = Math.hypot(x - p.x, y - p.y) / rad;
      if (d > 1) return;
      const a = d < 0.7 ? 1 : (1 - d) / 0.3;
      for (let q = 0; q < 3; q++) im.data[o + q] += (238 - im.data[o + q]) * a;
    });
  }
}

function blur(im, r) {
  const src = new Uint8ClampedArray(im.data);
  forPixels(im, { x0: 0, y0: 0, x1: im.width, y1: im.height }, (x, y, o) => {
    for (let c = 0; c < 3; c++) {
      let s = 0, n = 0;
      for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
        const yy = y + dy, xx = x + dx;
        if (yy >= 0 && xx >= 0 && yy < im.height && xx < im.width) { s += src[(yy * im.width + xx) * 4 + c]; n++; }
      }
      im.data[o + c] = s / n;
    }
  });
}

function noise(im, sigma, rand) {
  for (let i = 0; i < im.data.length; i += 4) {
    const n = (rand() + rand() + rand() - 1.5) * sigma * 2;
    for (let c = 0; c < 3; c++) im.data[i + c] += n;
  }
}

// clean：同一張圖沒劣化時的讀值（decode.js 的 read）。找不到位置的那一項不套（那一欄本來就讀不到）。回新影像，不改 image
export function degrade(image, spec, clean) {
  const im = { width: image.width, height: image.height, data: new Uint8ClampedArray(image.data) }, rand = random(spec.seed);
  const dm = clean.datamatrix, chars = clean.ocr.chars;
  for (const op of spec.ops) {
    if (op.kind === 'occlude' && op.target === 'datamatrix' && dm.box) occludeSymbol(im, dm.box, rand);
    else if (op.kind === 'occlude' && op.target === 'ocr' && chars) occludeChar(im, chars[Math.floor(chars.length / 2)].box, rand);
    else if (op.kind === 'glare' && dm.box) glareDots(im, dm.box, dm.size, rand);
    else if (op.kind === 'blur') blur(im, op.radius ?? 1);
    else if (op.kind === 'noise') noise(im, op.sigma ?? 4, rand);
  }
  return im;
}
