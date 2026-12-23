// @ts-check
// /vision/* 路由（計畫 P4-2）：跟 /production/* 一樣在伺服器這邊，靜態版沒有（只有預排回放）。
// 規則在 services/vision/service.js，這裡只對路由與狀態碼。
//   POST /vision/read?run=&operation=&attempt=    body 是 PNG，回 Reading；原圖、劣化後的圖與讀值存檔
//   GET  /vision/captures/{批次}/{截圖 ID}[?raw=1] 取回截圖（送去辨識的那張；raw 拿原圖）
//   GET  /vision/status                           解碼器版本、字元樣板版本、是否就緒
import { createDecoder } from '../services/vision/decode.js';
import { createVisionService } from '../services/vision/service.js';
import { createCaptureStore } from '../services/vision/store.js';

/** @typedef {import('./contracts/capture.js').VisionService} VisionService */

const PREFIX = '/vision';
const BODY_LIMIT = 4 * 1024 * 1024; // 640×480 的截圖約 100～300 KB
const STATUS = { bad_request: 400, not_found: 404 };

// vision：service.js 的服務，或還沒就緒時的 Promise（wasm 載入中）；store：截圖保存
// readable：瀏覽器能不能送圖來讀。私有服務由伺服器自己取像，不收（P7-3）
/**
 * @param {{ vision: VisionService | Promise<VisionService>, store: ReturnType<typeof createCaptureStore> }} services
 * @param {{ readable?: boolean }} [options]
 */
export function visionRoutes({ vision, store }, { readable = true } = {}) {
  return async (req, res, next) => {
    const url = new URL(req.url, 'http://local'), path = url.pathname;
    if (path !== PREFIX && !path.startsWith(`${PREFIX}/`)) return next();
    try {
      if (req.method === 'GET' && path === `${PREFIX}/status`) {
        const ready = await Promise.race([vision, null]);
        return json(res, 200, ready ? { ok: true, ...ready.status() } : { ok: true, ready: false });
      }
      const capture = req.method === 'GET' && /^\/vision\/captures\/([\w-]+)\/([^/]+)$/.exec(path);
      if (capture) {
        const png = store.png(capture[1], decodeURIComponent(capture[2]), { raw: url.searchParams.has('raw') });
        if (!png) return json(res, 404, { ok: false, code: 'not_found' });
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
        return res.end(png);
      }
      if (readable && req.method === 'POST' && path === `${PREFIX}/read`) {
        const png = await readBody(req);
        if (!png) return json(res, 413, { ok: false, code: 'too_large' });
        const q = url.searchParams;
        const result = await (await vision).read({ runId: q.get('run') ?? '', operationId: q.get('operation') ?? '',
          attempt: Number(q.get('attempt')), png });
        return json(res, result.ok ? 200 : STATUS[result.code] ?? 409, result);
      }
      json(res, 404, { ok: false, code: 'not_found', message: '沒有這個路由' });
    } catch (error) {
      json(res, 500, { ok: false, code: 'internal', message: error.message });
    }
  };
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > BODY_LIMIT) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function json(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(payload));
}

// 開 Vision 服務。截圖存 dir；ledger() 是批次帳，批次快照的情境從那裡讀。
// 解碼器載入中 vision 是還沒完成的 Promise；載入失敗記一次錯，之後的請求回 500
export function openVision({ dir, ledger, log }) {
  const store = createCaptureStore(dir);
  const vision = createDecoder().then(decoder => createVisionService({ decoder, store, runOf: id => ledger().getRun(id) }));
  vision.catch(error => log.error(`Vision 服務起不來：${error.message}`));
  return { vision, store };
}
