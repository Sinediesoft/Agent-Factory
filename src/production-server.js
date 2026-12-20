// Vite dev 中介（P3-2，主企劃 8.1；計畫 D1）：瀏覽器只打本機 /production/*，批次帳與 MES 都在 dev server 這邊。
// 靜態版（build）沒有這個中介，正式生產停用。規則在 services/production/store.js，這裡只對路由與狀態碼。
//   POST /production/runs                       建批次
//   GET  /production/runs、/production/runs/{id} 歷史批次；單批的快照、事件、交易與狀態
//   POST /production/runs/{id}/events            本機事件
//   POST /production/runs/{id}/mes/{method}      代打 MES
//   GET  /production/status                      Adapter、最後同步時間、未確認筆數
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadEnv } from 'vite';
import { createMes } from '../services/mes/adapter.js';
import { ProductionLedger } from '../services/production/store.js';

const PREFIX = '/production';
const BODY_LIMIT = 4 * 1024 * 1024; // 快照帶整份布局與時刻表，約幾十 KB
// 拒絕代碼對 HTTP 狀態；其他業務拒絕（check 的原因、MES 的拒絕、in_flight、retry_later…）都是 409
const STATUS = { bad_request: 400, not_found: 404, timeout: 504, unavailable: 502, unauthorized: 502 };

const ROUTES = [
  ['POST', /^\/runs$/, (ledger, body) => ledger.createRun(body), 201],
  ['GET', /^\/runs$/, ledger => ({ ok: true, runs: ledger.listRuns() })],
  ['GET', /^\/runs\/([\w-]+)$/, (ledger, body, id) => ledger.getRun(id) ?? { ok: false, code: 'not_found' }],
  ['POST', /^\/runs\/([\w-]+)\/events$/, (ledger, body, id) => ledger.appendEvent(id, body)],
  ['POST', /^\/runs\/([\w-]+)\/mes\/(\w+)$/, (ledger, body, id, method) => ledger.callMes(id, method, body)],
  ['GET', /^\/status$/, ledger => ({ ok: true, ...ledger.status() })],
];

export function productionRoutes(ledger) {
  return async (req, res, next) => {
    const [pathname] = req.url.split('?', 1);
    if (pathname !== PREFIX && !pathname.startsWith(`${PREFIX}/`)) return next();
    const path = pathname.slice(PREFIX.length);
    const route = ROUTES.map(([method, pattern, handle, created]) => method === req.method && { match: pattern.exec(path), handle, created })
      .find(r => r?.match);
    if (!route) return reply(res, 404, { ok: false, code: 'not_found', message: '沒有這個路由' });
    let body = {};
    if (req.method === 'POST') {
      const raw = await readBody(req);
      if (raw === null) return reply(res, 413, { ok: false, code: 'too_large' });
      try {
        body = raw.length ? JSON.parse(raw) : {};
      } catch {
        return reply(res, 400, { ok: false, code: 'bad_request', message: 'body 不是 JSON' });
      }
    }
    try {
      const result = await route.handle(ledger, body, ...route.match.slice(1));
      const ok = result.ok !== false;
      reply(res, ok ? route.created ?? 200 : STATUS[result.code] ?? 409, ok ? { ok: true, ...result } : result);
    } catch (error) {
      reply(res, 500, { ok: false, code: 'internal', message: error.message });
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
  return Buffer.concat(chunks).toString('utf8');
}

function reply(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(payload));
}

// dev server 啟動時開 .local/production/ 的兩個資料庫：mes.sqlite（MockMes）與 production.sqlite（批次帳）
// api.ledger 給 Vision 中介（src/vision-server.js）讀批次快照的情境
export function productionServerPlugin() {
  let ledger = null;
  return { name: 'agent-factory-production', api: { get ledger() { return ledger; } }, configureServer(server) {
    const env = { ...process.env, ...loadEnv(server.config.mode, server.config.envDir, 'MES_') };
    const root = server.config.root, dir = join(root, '.local', 'production');
    mkdirSync(dir, { recursive: true });
    const mes = createMes(env, { root }); // MES_ADAPTER=http 沒設定就在這裡丟錯，dev server 起不來
    ledger = new ProductionLedger({ path: join(dir, 'production.sqlite'), mes, adapter: env.MES_ADAPTER || 'mock' });
    server.middlewares.use(productionRoutes(ledger));
    server.httpServer?.once('close', () => { ledger.close(); mes.close(); });
  } };
}
