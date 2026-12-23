// 私有服務的入口（P7-2，計畫 D3～D5）：建置檔、同源 API、健康檢查與 Mock MES，不依賴 Vite。
// 路由與初始化跟 dev server 共用（src/*-server.js），差別只有：不收測試注入、不能切 Hermes 佇列、全站一次一個 AI 任務。
//   node server/index.js        設定見 config.js；部署見 deploy/
//   GET /health/live            程序活著
//   GET /health/ready           資料庫（含批次帳最近有沒有寫入失敗）、資料卷、Vision 與取像程序；Hermes 沒設定只標示，不影響就緒
import { accessSync, constants } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { controlGate } from '../services/production/control.js';
import { hermesProxy } from '../src/hermes-server.js';
import { openProduction, productionRoutes } from '../src/production-server.js';
import { openVision, visionRoutes } from '../src/vision-server.js';
import { admit } from './access.js';
import { createCapture } from './capture.js';
import { readConfig } from './config.js';
import { createRunner } from './runner.js';
import { staticFiles } from './static.js';
import { recordVersion } from './versions.js';

const HEADERS = { 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer' };
const STREAM = /^\/hermes\/runs\/[\w-]+\/events(\?|$)/;
const DRAIN_MS = 8000; // 關閉時等在途請求的時限；Compose 的 stop_grace_period 要比它長

function json(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(payload));
}

// 回 { url, capture, production, vision, close }。測試用 port 0
// connectCapture：取像程序的連線，測試換成假相機
export async function startFactory(config, { log = console, connectCapture = createCapture } = {}) {
  const files = staticFiles(config.dist);
  const production = openProduction({ dir: config.data, root: config.data, env: config.services, log });
  recordVersion(config.data, config);
  const vision = openVision({ dir: join(config.data, 'captures'), ledger: () => production.ledger, log });
  let decoder = 'loading', capture = null, runner = null;
  vision.vision.then(() => { decoder = 'ready'; }, () => { decoder = 'failed'; });

  function ready() {
    const checks = { database: 'ok', volume: 'ok', vision: decoder, capture: capture?.status().state ?? 'disabled' };
    try { production.ledger.status(); } catch { checks.database = 'failed'; }
    // 讀得到、卷可寫，寫入照樣可能失敗（磁碟滿、配額用完），所以也看批次帳最近的寫入
    const writeFailure = production.ledger.writeFailure();
    if (writeFailure && checks.database === 'ok') checks.database = 'write_failed';
    try { accessSync(config.data, constants.W_OK); } catch { checks.volume = 'failed'; }
    const ok = checks.database === 'ok' && checks.volume === 'ok' && decoder === 'ready' && ['ready', 'disabled'].includes(checks.capture);
    return { ok, checks, ...(writeFailure && { writeFailure }), hermes: config.hermes.url ? 'configured' : 'disabled' };
  }
  const health = (req, res, next) => {
    const path = req.url.split('?', 1)[0];
    if (path === '/health/live') return json(res, 200, { ok: true });
    if (path !== '/health/ready') return next();
    const report = ready();
    json(res, report.ok ? 200 : 503, report);
  };
  // runner 要等埠號（取像頁的網址）才建得起來，所以路由到開始接請求前才組
  let routes = [];
  const mount = () => [health, controlGate(production.control), hermesProxy({ ...config.hermes, queueControl: false, single: true }),
    productionRoutes(production.ledger, production.sync, { injection: false, control: production.control, runner }),
    visionRoutes(vision, { readable: false }), files];

  let closing = null;
  const streams = new Set(); // 開著的 SSE：不會自己結束，關閉時直接切，用戶端會從游標續傳
  const server = createServer(async (req, res) => {
    for (const [name, value] of Object.entries(HEADERS)) res.setHeader(name, value);
    const who = admit(req, config);
    if (!who.as) return json(res, who.status, { ok: false, code: who.code, message: who.message, error: who.message });
    if (closing) return json(res, 503, { ok: false, code: 'closing', message: '服務正在關閉', error: '服務正在關閉' });
    if (STREAM.test(req.url)) { streams.add(res); res.once('close', () => streams.delete(res)); }
    const run = async i => i < routes.length ? routes[i](req, res, () => run(i + 1))
      : json(res, 404, { ok: false, code: 'not_found', message: '沒有這個路由' });
    try { await run(0); } catch (error) {
      log.error(`${req.method} ${req.url.split('?', 1)[0]} 失敗：${error.message}`);
      if (res.headersSent) res.destroy(); else json(res, 500, { ok: false, code: 'internal' });
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(config.port, '127.0.0.1', resolve); });
  const url = `http://127.0.0.1:${server.address().port}`;
  if (config.cdp) capture = connectCapture({ cdp: config.cdp, page: `${url}/?capture`, log });
  runner = createRunner({ ledger: production.ledger, capture, vision: vision.vision, log });
  routes = mount();

  return { url, capture, production, vision, runner,
    // 停止接單、切斷 SSE，等其他在途請求做完（到時限就切），再關同步與兩個資料庫
    close: () => (closing ??= (async () => {
      const drained = new Promise(resolve => server.close(resolve));
      for (const res of streams) res.destroy();
      const timer = setTimeout(() => server.closeAllConnections(), DRAIN_MS);
      await Promise.all([drained, runner.stop(), capture?.stop()]);
      clearTimeout(timer);
      await production.close();
    })()) };
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  try {
    const factory = await startFactory(readConfig(process.env));
    console.info(`[factory] ${factory.url}`);
    for (const name of ['SIGTERM', 'SIGINT']) process.once(name, () => factory.close().then(() => process.exit(0), error => {
      console.error(error); process.exit(1);
    }));
  } catch (error) {
    console.error(`[factory] 起不來：${error.message}`);
    process.exit(1);
  }
}
