// 情境讀值（P3-0，主企劃 7.7）。P3 沒有影像，每次讀取的結果由情境決定；P4 換成 3D 截圖經 Vision 服務辨識，讀值形狀不變。
// 情境只決定讀出什麼與信心多少，判定一律交給 recognition.js 的 judge，不能直接指定判定結果。
//
// type Scenario = { name, seed, inject: Injection[] }
// type Injection = { at: { step, piece }, kind, times?, target?, actual_piece? }
//   注入目標寫工序與工件，不寫站號：動態建線的站號要依當批布局解析（operations 的 station）。
//   times 是前幾次讀取受影響（預設 1）：unreadable 注入 1 次時重讀會成功，注入 3 次時重讀耗盡。
//   swap 不看次數：錯的工件一直在機台裡，直到人工換件（replaced）。
//   mes_timeout、duplicate、out_of_order、late 不影響讀值，由 MES 與事件送出那一側處理。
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
const confuse = serial => serial.replace(/[018]/, ch => CONFUSABLE[ch]);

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

// 一次讀取。operation 來自 production-run.js 的 operationsOf；attempt 從 1 起算；code、date 是這批的配方代碼與日期。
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
