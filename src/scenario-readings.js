// 情境讀值（P3-0，主企劃 7.7）。P3 沒有影像，每次讀取的結果由情境決定；P4 換成 3D 截圖經 Vision 服務辨識，讀值形狀不變。
// 情境只決定讀出什麼與信心多少，判定一律交給 recognition.js 的 judge，不能直接指定判定結果。
//
// type Scenario = { name, seed, inject: Injection[] }
// type Injection = { at: { step, piece }, kind, times?, target?, actual_piece? }
//   注入目標寫工序與工件，不寫站號：動態建線的站號要依當批布局解析（operations 的 station）。
//   times 是前幾次讀取受影響（預設 1）：unreadable 注入 1 次時重讀會成功，注入 3 次時重讀耗盡。
//   swap 不看次數：錯的工件一直在機台裡，直到人工換件（replaced）。
//   mes_timeout、duplicate、out_of_order、late 不影響讀值，由 MES 與事件送出那一側處理。
//   vision_delay 也不影響讀值：Vision 服務前 times 次辨識晚 delay_ms 回應（P4-4，主企劃 11.5.3 第 3 點）。
import { pieceCode } from './recognition.js';

export const BASELINE = Object.freeze({ name: 'baseline', seed: 1, inject: Object.freeze([]) });
// 依讀取次數生效的注入，陣列順序就是套用順序
const APPLY_ORDER = ['ocr_confusion', 'low_confidence', 'unreadable'];
const PER_ATTEMPT = new Set(APPLY_ORDER);
const CONFUSABLE = { 0: 'O', 1: 'I', 8: 'B' };

// [0,1) 的雜湊值：同一組字串永遠同一個值，跟呼叫順序無關
function unit(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  return ((h ^ (h >>> 15)) >>> 0) / 2 ** 32;
}
const between = (lo, hi, key) => Math.round((lo + (hi - lo) * unit(key)) * 100) / 100;
export const confuse = serial => serial.replace(/[018]/, ch => CONFUSABLE[ch]);

export const injectionsAt = (scenario, { step, piece }) =>
  scenario.inject.filter(x => x.at.step === step && x.at.piece === piece);

// 這批的工序裡找不到的注入目標（例如 SO-002 沒有線割）。非空時情境不能用，畫面寫原因。
export const missingTargets = (scenario, operations) =>
  scenario.inject.filter(x => !operations.some(op => op.step === x.at.step && op.piece === x.at.piece)).map(x => x.at);

// 機台裡實際的工件：錯件情境在人工換件前是別件
export function actualPiece(scenario, operation, replaced = false) {
  const swap = injectionsAt(scenario, operation).find(x => x.kind === 'swap');
  return swap && !replaced ? swap.actual_piece : operation.piece;
}

// P4 起讀值從 3D 截圖讀出來（主企劃 7.2、7.7；計畫 D4）。讀值類注入不再改數字，改成兩種指令：
//   degradeFor 給 Vision 服務，這一次截圖辨識前要套的劣化；textureFor 給 3D 場景，那件工件頂面畫哪一件、字形對不對。
// type DegradeSpec = { seed, ops: Array<{ kind: 'glare' | 'occlude', target: 'datamatrix' | 'ocr' }> }
// 低信心只做微碼（反光點，D4），讀不到依 target 遮擋微碼、字元或兩者；遮擋排在反光後面（讀不到優先）。沒有注入回 null
export function degradeFor(scenario, operation, attempt) {
  const key = `${scenario.seed}:${operation.id}:${attempt}`;
  const ops = injectionsAt(scenario, operation)
    .filter(x => (x.kind === 'low_confidence' || x.kind === 'unreadable') && attempt <= (x.times ?? 1))
    .sort((a, b) => APPLY_ORDER.indexOf(a.kind) - APPLY_ORDER.indexOf(b.kind))
    .flatMap(x => x.kind === 'low_confidence' ? [{ kind: 'glare', target: 'datamatrix' }]
      : ((x.target ?? 'both') === 'both' ? ['datamatrix', 'ocr'] : [x.target]).map(target => ({ kind: 'occlude', target })));
  return ops.length ? { seed: Math.floor(unit(key) * 2 ** 32), ops } : null;
}

// 這一次辨識要晚多久回應（毫秒）。延遲算在 Vision 服務的逾時裡：超過逾時就是讀不到
export const VISION_DELAY_MS = 1500;
export const delayFor = (scenario, operation, attempt) => injectionsAt(scenario, operation)
  .filter(x => x.kind === 'vision_delay' && attempt <= (x.times ?? 1))
  .reduce((ms, x) => Math.max(ms, x.delay_ms ?? VISION_DELAY_MS), 0);

// 工件頂面這一刻的標記：錯件在人工換件前畫別件；字元混淆只在那一次截圖（attempt）把 0 畫成 O。
// 不給 attempt＝畫面上平常的樣子，不會混淆。回 { piece, glyphs: 'slashed' | 'confused' }
export function textureFor(scenario, operation, { attempt = 0, replaced = false } = {}) {
  const confused = attempt > 0 && injectionsAt(scenario, operation).some(x => x.kind === 'ocr_confusion' && attempt <= (x.times ?? 1));
  return { piece: actualPiece(scenario, operation, replaced), glyphs: confused ? 'confused' : 'slashed' };
}

// 一次讀取（P4 起只當 Node 測試的假讀值）。operation 來自 production-run.js 的 operationsOf；attempt 從 1 起算；
// code、date 是這批的配方代碼與日期。
export function readingFor({ scenario, operation, attempt, code, date, replaced = false }) {
  const key = `${scenario.seed}:${operation.id}:${attempt}`, actual = actualPiece(scenario, operation, replaced);
  let datamatrix = { text: pieceCode(code, actual, date), confidence: between(0.93, 0.99, `${key}:dm`) };
  let ocr = { text: actual, confidence: between(0.86, 0.96, `${key}:ocr`) };
  // 依固定順序套用，跟情境裡的注入順序無關：先混淆、再壓低信心，讀不到最後蓋掉同一欄（讀不到優先）
  const active = injectionsAt(scenario, operation).filter(x => PER_ATTEMPT.has(x.kind) && attempt <= (x.times ?? 1))
    .sort((a, b) => APPLY_ORDER.indexOf(a.kind) - APPLY_ORDER.indexOf(b.kind));
  for (const x of active) {
    const hits = field => (x.target ?? 'both') === 'both' || x.target === field;
    if (x.kind === 'unreadable') {
      if (hits('datamatrix')) datamatrix = { text: null, confidence: 0 };
      if (hits('ocr')) ocr = { text: null, confidence: 0 };
    } else if (x.kind === 'low_confidence') {
      if (hits('datamatrix')) datamatrix = { ...datamatrix, confidence: between(0.4, 0.65, `${key}:dm-low`) };
      if (hits('ocr')) ocr = { ...ocr, confidence: between(0.4, 0.65, `${key}:ocr-low`) };
    } else if (x.kind === 'ocr_confusion') ocr = { ...ocr, text: confuse(ocr.text) };
  }
  return { datamatrix, ocr };
}

// 情境（P3-5 選單，P4-4 改成生產列的一鍵按鈕，主企劃 7.7）。注入目標依當批的工序解析：P03 的第 3 道工序
// （PM6、PC6 是線割，SP3 是品檢），找不到 P03 時用第一件。錯件放進的是下一件。
//   讀不到注入 3 次：自動重讀耗盡停線，停線後再讀（第 4 次）就讀得到，也可以人工放行
//   低信心、字元混淆注入 1 次：重讀成功，只報一次工
//   MES 逾時：進站第 1 次逾時（MES 已記帳），重送拿回原結果；遲到：回應慢但沒逾時
//   重送：進站確認後用原 ID 再送報工與辨識；亂序：讀值前先送還不該送的出站
//   辨識延遲：第 1 次辨識晚 1.5 秒回應（沒到逾時），時鐘停在關卡等結果
export const PRESETS = Object.freeze([
  ['baseline', '正常', () => []],
  ['swap', '錯件', (at, next) => [{ kind: 'swap', at, actual_piece: next }]],
  ['unreadable', '讀不到', at => [{ kind: 'unreadable', at, times: 3 }]],
  ['low_confidence', '低信心', at => [{ kind: 'low_confidence', at, times: 1 }]],
  ['ocr_confusion', '字元混淆', at => [{ kind: 'ocr_confusion', at, times: 1 }]],
  ['mes_timeout', 'MES 逾時', at => [{ kind: 'mes_timeout', at, call: 'track_in', times: 1 }]],
  ['duplicate', '重送', at => [{ kind: 'duplicate', at }]],
  ['out_of_order', '亂序', at => [{ kind: 'out_of_order', at }]],
  ['late', '遲到', at => [{ kind: 'late', at, call: 'track_in', times: 1 }]],
  // 錯件停線後隔離重排，MES 拒收第 2 版一次（P3-6）：維持停線，按重試 MES 再發布
  ['schedule_reject', '改排被拒', (at, next) => [{ kind: 'swap', at, actual_piece: next }, { kind: 'schedule_reject', at, revision: 2 }]],
  ['vision_delay', '辨識延遲', at => [{ kind: 'vision_delay', at, times: 1, delay_ms: VISION_DELAY_MS }]],
].map(([name, label, inject]) => Object.freeze({ name, label, inject })));

// operations：這批第 1 版的工序（production-run.js 的 operationsOf）。回 Scenario；找不到目標時 inject 指向不存在的工序，
// 由 missingTargets 擋下
/** @returns {import('./contracts/production.js').Scenario} */
export function presetScenario(name, operations) {
  const preset = PRESETS.find(p => p.name === name) ?? PRESETS[0];
  const pieces = [...new Set(operations.map(op => op.piece))].sort();
  const piece = pieces.includes('P03') ? 'P03' : pieces[0];
  const route = operations.filter(op => op.piece === piece).sort((a, b) => a.index - b.index);
  const step = route[Math.min(2, route.length - 1)]?.step ?? 'WIRE';
  const next = pieces[(pieces.indexOf(piece) + 1) % pieces.length] ?? 'P04';
  return { name: preset.name, seed: 1, inject: preset.inject({ step, piece }, next) };
}
