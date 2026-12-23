// @ts-check
// 工件標記與辨識判定（P3-0，主企劃 7.3、7.1.1）。讀值在 P3 由情境產生（scenario-readings.js），P4 換成 Vision 服務，判定不變。
//
// 微碼內容：配方代碼-工件-日期-檢查碼，例如 PM6-P03-20261219-K。檢查碼用 ISO/IEC 7064 MOD 37,36，
// 任一個字元讀錯（含 0/O、1/I、8/B）都會讓檢查碼對不上。雷雕字元只有工件序號 P03。

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const SERIAL = /^P\d{2}$/;
const CODE = /^([0-9A-Z]{2,4})-(P\d{2})-(\d{8})-([0-9A-Z])$/;
export const DEFAULT_THRESHOLDS = Object.freeze({ datamatrix: 0.8, ocr: 0.7 });

function checkChar(body) {
  let p = 36;
  for (const ch of body.replaceAll('-', '')) {
    const a = ALPHABET.indexOf(ch);
    if (a < 0) return null;
    const s = (p + a) % 36 || 36;
    p = (s * 2) % 37;
  }
  return ALPHABET[(37 - p) % 36];
}

export function pieceCode(recipeCode, piece, date) {
  const body = `${recipeCode}-${piece}-${date}`;
  return `${body}-${checkChar(body)}`;
}

// 格式或檢查碼不對回 null
export function parseCode(text) {
  const m = CODE.exec(text ?? '');
  if (!m || checkChar(`${m[1]}-${m[2]}-${m[3]}`) !== m[4]) return null;
  return { recipe: m[1], piece: m[2], date: m[3] };
}

// type Reading = { datamatrix: { text, confidence }, ocr: { text, confidence } }，讀不到時 text 是 null
// expected：MES 派工的工件，{ code: 配方代碼, piece, date }
// 回 { result, reason?, read }。result 照主企劃 7.4：
//   match 一致：微碼完全等於預期、字元序號等於預期，兩者都達門檻
//   mismatch 確認錯件：有一個達門檻的讀值指向別件（微碼要整串相同，配方或日期不同也算別件），另一個沒有讀出不同的號碼
//   low_confidence：讀得到但有一個低於門檻，或兩個達門檻的讀值號碼互相矛盾（reason 'conflict'）
//   unreadable：微碼沒讀出、格式不符或檢查碼錯，或字元不是工件序號
// read 是兩個讀值讀出的序號，給停線面板寫「實讀」。
export function judge(reading, expected, thresholds = DEFAULT_THRESHOLDS) {
  const wanted = pieceCode(expected.code, expected.piece, expected.date);
  const code = parseCode(reading.datamatrix.text);
  const dm = code && { serial: code.piece, right: reading.datamatrix.text === wanted,
    ok: reading.datamatrix.confidence >= thresholds.datamatrix };
  const ocr = SERIAL.test(reading.ocr.text ?? '') && { serial: reading.ocr.text, right: reading.ocr.text === expected.piece,
    ok: reading.ocr.confidence >= thresholds.ocr };
  const read = { datamatrix: dm ? dm.serial : null, ocr: ocr ? ocr.serial : null };
  const wrong = [dm, ocr].find(r => r && r.ok && !r.right);
  if (wrong) {
    const other = wrong === dm ? ocr : dm;
    return other && other.ok && other.serial !== wrong.serial
      ? { result: 'low_confidence', reason: 'conflict', read } : { result: 'mismatch', read };
  }
  if (dm && ocr && dm.ok && ocr.ok) return { result: 'match', read };
  const missing = !dm && !ocr ? 'both' : !dm ? 'datamatrix' : !ocr ? 'ocr' : null;
  if (missing) return { result: 'unreadable', reason: missing, read };
  return { result: 'low_confidence', reason: !dm.ok && !ocr.ok ? 'both' : !dm.ok ? 'datamatrix' : 'ocr', read };
}
