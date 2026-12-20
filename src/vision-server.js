// Vite dev 中介 /vision/*（計畫 P4-2）：跟 /production/* 一樣在 dev server 這邊，靜態版沒有（只有預排回放）。
// 規則在 services/vision/service.js，這裡只對路由與狀態碼。
//   POST /vision/read?run=&operation=&attempt=    body 是 PNG，回 Reading；原圖、劣化後的圖與讀值存檔
//   GET  /vision/captures/{批次}/{截圖 ID}[?raw=1] 取回截圖（送去辨識的那張；raw 拿原圖）
//   GET  /vision/status                           解碼器版本、字元樣板版本、是否就緒
import { join } from 'node:path';
import { createDecoder } from '../services/vision/decode.js';
import { createVisionService } from '../services/vision/service.js';
import { createCaptureStore } from '../services/vision/store.js';

const PREFIX = '/vision';
const BODY_LIMIT = 4 * 1024 * 1024; // 640×480 的截圖約 100～300 KB
const STATUS = { bad_request: 400, not_found: 404 };

// vision：service.js 的服務，或還沒就緒時的 Promise（wasm 載入中）；store：截圖保存
export function visionRoutes({ vision, store }) {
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
      if (req.method === 'POST' && path === `${PREFIX}/read`) {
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

// 截圖存 .local/production/captures/（不進 git）。批次快照從 /production 中介的批次帳讀
export function visionServerPlugin() {
  return { name: 'agent-factory-vision', configureServer(server) {
    const production = server.config.plugins.find(p => p.name === 'agent-factory-production');
    const store = createCaptureStore(join(server.config.root, '.local', 'production', 'captures'));
    const vision = createDecoder().then(decoder => createVisionService({ decoder, store, runOf: id => production.api.ledger.getRun(id) }));
    vision.catch(error => server.config.logger.error(`Vision 服務起不來：${error.message}`));
    server.middlewares.use(visionRoutes({ vision, store }));
  } };
}
