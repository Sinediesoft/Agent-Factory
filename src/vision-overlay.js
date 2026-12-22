// 監控子畫面（計畫 P4-4，D3；主企劃 9.3）：機內視角右下角顯示這台機台最近一次送去辨識的那張截圖，
// 微碼框、字元框、讀值、信心值與燈號畫在同一張圖上，框位就是 Vision 服務回的像素座標。
// 上半是純函式，吃批次帳 GET /runs/{id} 的結果（view）；下半 mountVisionPip 只畫 DOM。
// 只看 3D 正在播的批次：換批或切單後沒有那一批的辨識，子畫面自然清空（9.4）。
import { DEFAULT_THRESHOLDS, parseCode, pieceCode } from './recognition.js';

const SERIAL = /^P\d{2}$/;
// 燈號：一致綠、錯件紅、讀不到或低信心橘、等結果灰
const LIGHT = { match: 'match', mismatch: 'mismatch', unreadable: 'warn', low_confidence: 'warn' };
export const RESULT_TEXT = { match: '一致', mismatch: '錯件', unreadable: '讀不到', low_confidence: '低信心' };
const FIELD_TEXT = { datamatrix: '微碼', ocr: '字元', both: '微碼與字元', conflict: '微碼與字元矛盾' };

export const captureUrl = (runId, captureId, { raw = false } = {}) =>
  `/vision/captures/${encodeURIComponent(runId)}/${encodeURIComponent(captureId)}${raw ? '?raw=1' : ''}`;
const pct = v => `${Math.round(v * 100)}%`;

// 一個欄位的框色：讀不出或格式不對、低於門檻是橘；達門檻但指向別件是紅；達門檻又對是綠
function fieldTone(value, wanted, threshold, valid) {
  if (!value.text || !valid(value.text)) return 'warn';
  if (value.confidence < threshold) return 'warn';
  return value.text === wanted ? 'match' : 'mismatch';
}

// 四角（Quad 或 Rect）→ 依序的點
const quadPoints = q => ['topLeft', 'topRight', 'bottomRight', 'bottomLeft'].map(k => [q[k].x, q[k].y]);
const rectPoints = r => [[r.x, r.y], [r.x + r.width, r.y], [r.x + r.width, r.y + r.height], [r.x, r.y + r.height]];

// 這一批在這台機台最後一次辨識（依 seq）。沒有截圖的（相機沒就緒、讀值逾時）也算，子畫面寫原因，不留舊圖
export function latestAt(view, station) {
  let last = null;
  for (const op of Object.values(view.state.operations))
    for (const e of op.recognitions) if (e.station === station && (!last || e.seq > last.seq)) last = e;
  return last;
}

// 一次讀值的兩個框：[{ field, tone, points, label }]，座標是截圖像素。監控子畫面與工件履歷共用
export function readingMarks({ recipeCode, date, settings }, { reading, expected_piece: expected }) {
  const thresholds = settings?.thresholds ?? DEFAULT_THRESHOLDS, { datamatrix, ocr } = reading, marks = [];
  if (datamatrix.box) marks.push({ field: 'datamatrix', points: quadPoints(datamatrix.box),
    tone: fieldTone(datamatrix, pieceCode(recipeCode, expected, date), thresholds.datamatrix, t => Boolean(parseCode(t))),
    label: `微碼 ${parseCode(datamatrix.text)?.piece ?? '?'} ${pct(datamatrix.confidence)}` });
  if (ocr.box) marks.push({ field: 'ocr', points: rectPoints(ocr.box),
    tone: fieldTone(ocr, expected, thresholds.ocr, t => SERIAL.test(t)), label: `${ocr.text} ${pct(ocr.confidence)}` });
  return marks;
}

// recognizing：驅動端正在讀的那一道（production.wait.recognizing），在這台時亮灰燈。
// 回 null（沒有批次）或 { light, caption, lines, image?, marks }
//   image: { src, rawSrc?, width, height }；marks 見 readingMarks
export function overlayModel(view, station, recognizing = null) {
  if (!view) return null;
  const pending = recognizing?.station === station ? recognizing : null;
  const waiting = pending && `辨識中 ${pending.operation_id}，第 ${pending.attempt} 次…`;
  const event = latestAt(view, station);
  if (!event) return { light: pending ? 'pending' : null, caption: waiting ?? '這一批在這台還沒辨識', lines: [], image: null, marks: [] };
  const { run } = view, { reading } = event, capture = reading.capture;
  const why = event.reason ? `（${FIELD_TEXT[event.reason] ?? event.reason}）` : '';
  const missing = reading.timeout ? '讀值逾時，沒有截圖' : reading.error ? `沒有截圖：${reading.error}` : null;
  return {
    light: pending ? 'pending' : LIGHT[event.result],
    caption: waiting ?? `${event.operation_id} 第 ${event.attempt} 次 · 應為 ${event.expected_piece} · ${RESULT_TEXT[event.result]}${why}`,
    lines: [`微碼 ${reading.datamatrix.text ?? '讀不到'} · ${pct(reading.datamatrix.confidence)}`,
      `字元 ${reading.ocr.text ?? '讀不到'} · ${pct(reading.ocr.confidence)}`, ...(missing ? [missing] : [])],
    image: capture ? { src: captureUrl(run.id, capture.id), rawSrc: capture.degrade ? captureUrl(run.id, capture.id, { raw: true }) : null,
      width: capture.width, height: capture.height } : null,
    marks: readingMarks(run, event),
  };
}

// ---- DOM ----
const SVG = 'http://www.w3.org/2000/svg';
const svgEl = (tag, attrs) => {
  const node = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
};

export function drawMarks(svg, { width, height }, marks) {
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.replaceChildren(...marks.flatMap(mark => {
    // 微碼標籤放框下方（右邊會超出截圖），字元標籤放框右邊（下方是微碼）
    const xs = mark.points.map(p => p[0]), ys = mark.points.map(p => p[1]);
    const [x, y] = mark.field === 'datamatrix' ? [Math.min(...xs), Math.max(...ys) + 30] : [Math.max(...xs) + 10, Math.min(...ys) + 28];
    const text = svgEl('text', { x, y, class: `tone-${mark.tone}` });
    text.textContent = mark.label;
    return [svgEl('polygon', { points: mark.points.map(p => p.join(',')).join(' '), class: `tone-${mark.tone}` }), text];
  }));
}
// 工件履歷裡的一張截圖，框疊在圖上
export function markedPicture({ src, alt, width, height, marks }) {
  const frame = document.createElement('div'), svg = svgEl('svg', { 'aria-hidden': 'true' });
  frame.className = 'vision-pip-frame';
  frame.append(Object.assign(document.createElement('img'), { alt, loading: 'lazy', src }), svg);
  drawMarks(svg, { width, height }, marks);
  return frame;
}

// model()：目前要畫的 overlayModel（null 時藏起來）
// 換圖時，新圖載完之前（data-loading）圖與框都不顯示，框不會疊在上一張圖上
export function mountVisionPip({ model, prefix = 'vision-pip' }) {
  const $ = suffix => document.getElementById(prefix + suffix);
  const root = $(''), img = $('-img'), marks = $('-marks'), caption = $('-caption');
  const lines = $('-lines'), empty = $('-empty');
  let key = '';
  img.addEventListener('load', () => { delete img.parentElement.dataset.loading; });
  img.addEventListener('error', () => { empty.hidden = false; empty.textContent = '截圖載入失敗'; });
  function render() {
    const m = model(), next = JSON.stringify(m);
    if (next === key) return;
    key = next;
    root.hidden = !m;
    if (!m) return;
    root.dataset.light = m.light ?? 'none';
    caption.textContent = m.caption;
    lines.replaceChildren(...m.lines.map(t => Object.assign(document.createElement('span'), { textContent: t })));
    empty.hidden = Boolean(m.image);
    empty.textContent = m.image ? '' : m.lines.length ? '沒有截圖' : '等第一張截圖';
    img.hidden = !m.image;
    marks.toggleAttribute('hidden', !m.image); // SVG 元素沒有 hidden 屬性，要改 attribute
    if (!m.image) { img.removeAttribute('src'); marks.replaceChildren(); return; }
    if (img.getAttribute('src') !== m.image.src) { img.parentElement.dataset.loading = ''; img.src = m.image.src; }
    drawMarks(marks, m.image, m.marks);
  }
  return { render };
}
