// 工件標記（計畫 P4-1，主企劃 7.3）：工件頂面一張貼圖，左下 DataMatrix 微碼、左上雷雕序號，右上角留白（CNC 刀具伸進辨識畫面右上角）。
// 微碼內容 配方-工件-日期-檢查碼（recognition.js 的 pieceCode）。序號的 0 加斜線；字元混淆時那一次截圖把 0 畫成沒斜線的 O
// （P4-0B 定案），Vision 服務的字型樣板（services/vision/glyphs/）就是用這裡的畫法畫的，改畫法要一起重做樣板。
//
// 這個檔案不碰 DOM 與 three.js：drawMark 畫在任何 2D context 上，微碼矩陣由呼叫端用 zxing-wasm 的 writer 產生
// （瀏覽器與 Node 載 wasm 的方式不同）。
import { pieceCode } from './recognition.js';
import { confuse } from './scenario-readings.js';

// 貼圖尺寸與排法（P4-0 實測基準）。工件頂面 0.75×0.5，貼圖 x 對工件 +X、y 對工件 +Z
export const MARK = Object.freeze({
  width: 750, height: 500, module: 20, margin: 40, baseline: 170,
  font: '700 150px "Barlow Condensed"', surface: '#c9d4da', ink: '#1d2326', engraving: '#2a3236',
});

// 標記內容。piece 是貼圖上畫的那一件（錯件時是別件，見 scenario-readings.js 的 textureFor）
export function markOf({ recipeCode, date, piece, glyphs = 'slashed' }) {
  const code = pieceCode(recipeCode, piece, date), serial = glyphs === 'confused' ? confuse(piece) : piece;
  return { code, serial, key: `${code}|${serial}` };
}

// zxing-wasm writer 的 writeBarcode → 模組矩陣 { width, height, data }（每格一個位元組，0 是暗模組）。12×26 的矩形符號
export async function dataMatrixSymbol(writeBarcode, code) {
  const out = await writeBarcode(code, { format: 'DataMatrix', scale: 1, addQuietZones: false });
  if (out.error) throw new Error(`DataMatrix 產生失敗：${out.error}`);
  return out.symbol;
}

// 雷雕序號：0 加一道斜線，跟 O 分得開（工業標記常用）
export function drawSerial(g, text, x, baseline) {
  let cx = x;
  for (const ch of text) {
    g.fillText(ch, cx, baseline);
    const w = g.measureText(ch).width;
    if (ch === '0') {
      const h = g.measureText('0').actualBoundingBoxAscent, top = baseline - h;
      g.save();
      g.strokeStyle = g.fillStyle;
      g.lineWidth = h * 0.11;
      g.lineCap = 'butt';
      g.beginPath();
      g.moveTo(cx + w * 0.28, baseline - h * 0.22);
      g.lineTo(cx + w * 0.72, top + h * 0.22);
      g.stroke();
      g.restore();
    }
    cx += w;
  }
}

// 整張貼圖畫在 g（MARK.width×MARK.height）。每個暗模組畫一個整數像素的方塊，不縮放失真
export function drawMark(g, { symbol, serial }) {
  const { width, height, module, margin, baseline } = MARK;
  g.fillStyle = MARK.surface;
  g.fillRect(0, 0, width, height);
  const y0 = height - margin - symbol.height * module;
  g.fillStyle = MARK.ink;
  for (let y = 0; y < symbol.height; y++) for (let x = 0; x < symbol.width; x++)
    if (symbol.data[y * symbol.width + x] === 0) g.fillRect(margin + x * module, y0 + y * module, module, module);
  g.font = MARK.font;
  g.textBaseline = 'alphabetic';
  g.fillStyle = MARK.engraving;
  drawSerial(g, serial, margin, baseline);
}

// 微碼與序號在工件頂面占的範圍（工件局部座標，X 長 0.75、Z 寬 0.5）。加工痕跡（線割切痕、放電凹痕）要避開這裡
export function markFootprint(symbol = { width: 26, height: 12 }) {
  const { width, height, module, margin } = MARK, sx = 0.75 / width, sz = 0.5 / height;
  return { right: (margin + symbol.width * module) * sx - 0.375, serialBottom: MARK.baseline * sz - 0.25,
    symbolTop: (height - margin - symbol.height * module) * sz - 0.25 };
}
