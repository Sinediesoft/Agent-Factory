// @ts-check
// Vision 服務（計畫 P4-2，主企劃 7.2、7.6、7.7）：一張截圖 → 讀值。劣化由這裡依批次快照的情境決定，
// 瀏覽器只送批次、工序、第幾次與 PNG，不能指定要套什麼。讀值不寫批次帳：瀏覽器拿到後照 P3 記 recognition.completed。
//
// 回的讀值是 recognition.js 的 Reading，多帶 box（疊加用）、capture 與 timing：
//   capture: { id, width, height, degrade: DegradeSpec | null }，id＝辨識事件 ID `${批次}:${工序}:recognition:${第幾次}`
//   timing: { png, datamatrix, ocr, total }（毫秒）；逾時時 timeout: true，兩欄都讀不到
import { recognitionId } from '../../src/domain/event-ids.js';
import { degradeFor, delayFor } from '../../src/scenario-readings.js';
import { degrade } from './degrade.js';
import { decodePng, encodePng } from './png.js';

export const DEFAULT_TIMEOUT_MS = 3000; // 逾時算讀不到，照讀不到重讀，不是 MES 失敗
const UNREAD = Object.freeze({ text: null, confidence: 0 });
const fail = (code, message) => ({ ok: false, code, message });

// runOf(id)：批次帳的 getRun（要有 run.scenario 與 run.revisions）。decoder：decode.js 的 createDecoder 結果
/** @returns {import('../../src/contracts/capture.js').VisionService} */
export function createVisionService({ decoder, store, runOf, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const inflight = new Map(); // 同一個 ID 同時送兩次只解一次

  async function decodeOnce(id, run, op, attempt, png) {
    const started = performance.now();
    let image;
    try {
      image = decodePng(png);
    } catch (error) {
      return fail('bad_request', error.message);
    }
    const pngMs = performance.now() - started, spec = degradeFor(run.scenario, op, attempt);
    const delay = delayFor(run.scenario, op, attempt);
    let degraded = null;
    // 辨識延遲注入（P4-4）排在解碼前，跟解碼一起算逾時
    const work = (async () => {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      const clean = await decoder.read(image);
      if (!spec) return clean;
      degraded = degrade(image, spec, clean);
      return decoder.read(degraded);
    })();
    let timer;
    const late = new Promise(resolve => { timer = setTimeout(resolve, timeoutMs, null); });
    const got = await Promise.race([work, late]).finally(() => clearTimeout(timer));
    const reading = {
      ...(got ?? { datamatrix: UNREAD, ocr: UNREAD, timeout: true }),
      capture: { id, width: image.width, height: image.height, degrade: spec },
      timing: { png: pngMs, ...got?.timing, ...(delay && { delay }), total: performance.now() - started },
    };
    store.save(run.id, id, { raw: png, degraded: got && degraded && encodePng(degraded), reading });
    return { ok: true, reading };
  }

  return {
    async read({ runId, operationId, attempt, png }) {
      if (!Number.isInteger(attempt) || attempt < 1) return fail('bad_request', 'attempt 要是 1 起算的整數');
      const run = runOf(runId)?.run;
      const op = run?.revisions.flatMap(r => r.operations).find(o => o.id === operationId);
      if (!op) return fail('not_found', run ? `批次沒有工序 ${operationId}` : `沒有批次 ${runId}`);
      const id = recognitionId(runId, operationId, attempt), seen = store.get(runId, id);
      if (seen) return { ok: true, reading: seen, replayed: true };
      if (!inflight.has(id)) inflight.set(id, decodeOnce(id, run, op, attempt, png).finally(() => inflight.delete(id)));
      return inflight.get(id);
    },
    status: () => ({ ready: true, ...decoder.version, timeoutMs }),
  };
}
