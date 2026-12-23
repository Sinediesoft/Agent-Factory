// /production/* 路由（P3-2，主企劃 8.1；計畫 D1）：瀏覽器只打同源的 /production/*，批次帳與 MES 都在伺服器這邊。
// 靜態版（GitHub Pages）沒有這組路由，正式生產停用。規則在 services/production/store.js，這裡只對路由與狀態碼。
//   POST /production/plans/verify               套用前用同一份內容重算核對，不寫入（P7-1）
//   POST /production/runs                       建批次：一定要帶 approval，重算相符才建；重送同一個核准回同一批
//   GET  /production/runs、/production/runs/{id} 歷史批次；單批的快照、事件、交易與狀態
//   GET  /production/runs/latest                 最新一批的代號 { id }，空帳是 null；不摺疊任何一批（P8-4）
//   POST /production/runs/{id}/events            本機事件（開發版的瀏覽器推進用）
//   POST /production/runs/{id}/mes/{method}      代打 MES（同上）
//   GET  /production/live                        跟隨畫面輪詢：目前批次、版本、時鐘、等待原因與控制權（P7-3）
//   POST /production/commands/{action}           對伺服器推進的批次下指令：開始、倍率、停線處置、終止（私有服務，server/runner.js）
//   GET、POST /production/control[/renew]        控制權：查詢、取得或接手、續租（services/production/control.js）
//   GET  /production/status[?run={id}]           Adapter、最後同步時間、未確認筆數；hermes 是履歷副本的同步狀態（P5-3）
//   POST /production/sync                        { production_run_id, target_seq? } 這批優先補送，最多等 3 秒，回同步狀態
// 會改批次的寫入都要帶目前的控制權編號（x-control-epoch），body 讀完後、執行前才核對，中間沒有空檔。
// 履歷副本同步（src/hermes-sync.js）只在 HERMES_FACTORY_SYNC_ENABLED 開啟且設定齊全時啟動，跟伺服器一起啟停。
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createMes } from '../services/mes/adapter.js';
import { ControlLease, epochOf } from '../services/production/control.js';
import { ProductionLedger } from '../services/production/store.js';
import { SyncStore } from '../services/production/sync-store.js';
import { createHermesSync, httpTransport, syncConfig } from './hermes-sync.js';

const PREFIX = '/production';
const BODY_LIMIT = 4 * 1024 * 1024; // 快照帶整份布局與時刻表，約幾十 KB
// 拒絕代碼對 HTTP 狀態；其他業務拒絕（check 的原因、MES 的拒絕、in_flight、retry_later…）都是 409
const STATUS = { bad_request: 400, injection_disabled: 403, not_found: 404, timeout: 504, unavailable: 502, unauthorized: 502, not_final: 502, server_driven: 403, closing: 503 };

// 沒啟動同步時看板看到的狀態：沒開、或開了但設定不齊（problem 是原因）
export const syncOff = config => ({ status: () => ({ enabled: config.enabled, configured: false, source: config.source,
  problem: config.problem, state: config.enabled ? 'unconfigured' : 'disabled' }) });

// 測試注入（情境的錯件、逾時等）只在 dev server 開放；私有服務只收沒有注入的批次（P7-2）
const injected = ({ scenario }) => scenario !== undefined && !(Array.isArray(scenario?.inject) && !scenario.inject.length);
const refuseInjection = { ok: false, code: 'injection_disabled', message: '這個服務不收測試注入' };

// 私有服務由伺服器推進批次，瀏覽器不能自己送事件、報工
const serverDriven = { ok: false, code: 'server_driven', message: '批次由伺服器推進，請用 /production/commands' };
// 沒有伺服器推進時（開發版）給唯讀分頁看的：批次由握有控制權的分頁推進，時鐘只知道最後一筆入帳的關卡
const followed = head => ({ run_id: head?.id ?? null, version: head?.version ?? null, driving: false });

const WRITE = { write: true };
const ROUTES = [
  ['GET', /^\/control$/, ({ control }) => ({ ok: true, control: control?.current() ?? null })],
  ['POST', /^\/control$/, ({ control, who }, { holder, take }) => control.acquire({ holder, take: take === true, who })],
  ['POST', /^\/control\/renew$/, ({ control, epoch }) => control.renew(epoch)],
  ['GET', /^\/live$/, ({ ledger, runner, control }) => ({ ok: true, ...(runner?.live() ?? followed(ledger.head())), control: control?.current() ?? null })],
  ['POST', /^\/commands\/(\w+)$/, ({ runner }, body, action) => runner ? runner.command(action, body) : { ok: false, code: 'not_found', message: '這個服務不由伺服器推進' }, WRITE],
  ['POST', /^\/plans\/verify$/, ({ ledger, injection }, body) => {
    if (!injection && injected(body)) return refuseInjection;
    const { ok, code, message, replayed } = ledger.verifyPlan(body);
    return ok ? { ok, replayed: replayed ?? null } : { ok, code, message };
  }],
  ['POST', /^\/runs$/, ({ ledger, injection, runner }, body) => !injection && injected(body) ? refuseInjection
    : body.approval ? (runner ?? { create: input => ledger.createRun(input) }).create(body)
    : { ok: false, code: 'bad_request', message: '建批次要帶方案核准內容（approval）' }, { write: true, created: 201 }],
  ['GET', /^\/runs$/, ({ ledger }) => ({ ok: true, runs: ledger.listRuns() })],
  ['GET', /^\/runs\/latest$/, ({ ledger }) => ({ ok: true, id: ledger.latestRunId() })],
  ['GET', /^\/runs\/([\w-]+)$/, ({ ledger }, body, id) => ledger.getRun(id) ?? { ok: false, code: 'not_found' }],
  ['POST', /^\/runs\/([\w-]+)\/events$/, ({ ledger, runner }, body, id) => runner ? serverDriven : ledger.appendEvent(id, body), WRITE],
  ['POST', /^\/runs\/([\w-]+)\/mes\/(\w+)$/, ({ ledger, runner }, body, id, method) => runner ? serverDriven : ledger.callMes(id, method, body), WRITE],
  ['GET', /^\/status$/, ({ ledger, sync, query }) => {
    const run = query.get('run');
    if (run && !ledger.identity(run) && !ledger.getRun(run)) return { ok: false, code: 'not_found' };
    return { ok: true, ...ledger.status(), hermes: sync.status(run || null) };
  }],
  ['POST', /^\/sync$/, async ({ ledger, sync }, body) => {
    const id = body.production_run_id, target = body.target_seq ?? null;
    if (typeof id !== 'string' || (target !== null && !(Number.isInteger(target) && target >= 0)))
      return { ok: false, code: 'bad_request', message: '要有 production_run_id，target_seq 是非負整數' };
    if (!ledger.identity(id) && !ledger.getRun(id)) return { ok: false, code: 'not_found' };
    if (!sync.sync) return { ok: true, hermes: sync.status(id) };
    const hermes = await sync.sync(id, target);
    if (body.run_uid != null && hermes.run_uid !== body.run_uid) return { ok: false, code: 'conflict', message: 'run_uid 與本機不符' };
    return hermes.included ? { ok: true, hermes } : { ok: false, code: 'not_included', hermes };
  }],
];

// control：ControlLease，沒給就不核對控制權（只有測試）；runner：伺服器推進，null 是由瀏覽器推進（開發版）
export function productionRoutes(ledger, sync = syncOff({ enabled: false, source: null, problem: 'disabled' }),
  { injection = true, control = null, runner = null } = {}) {
  return async (req, res, next) => {
    const [pathname, search = ''] = req.url.split('?', 2);
    if (pathname !== PREFIX && !pathname.startsWith(`${PREFIX}/`)) return next();
    const path = pathname.slice(PREFIX.length), query = new URLSearchParams(search);
    const route = ROUTES.map(([method, pattern, handle, flags = {}]) => method === req.method && { match: pattern.exec(path), handle, ...flags })
      .find(r => r?.match);
    if (!route) return reply(res, 404, { ok: false, code: 'not_found', message: '沒有這個路由' });
    let body = {};
    if (req.method === 'POST') {
      const raw = await readBody(req);
      if (raw === null) return reply(res, 413, { ok: false, code: 'too_large' });
      try {
        body = raw.length ? JSON.parse(raw) : {};
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
      } catch {
        return reply(res, 400, { ok: false, code: 'bad_request', message: 'body 不是 JSON 物件' });
      }
    }
    try {
      const epoch = epochOf(req), who = req.headers['tailscale-user-login'] ?? null;
      const result = (route.write && control?.check(epoch))
        || await route.handle({ ledger, sync, query, injection, control, runner, epoch, who }, body, ...route.match.slice(1));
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

// 開一套生產服務：dir 裡的兩個資料庫 mes.sqlite（MockMes）與 production.sqlite（批次帳），加上履歷同步。
// Mac 的 dev server（src/dev-server.js）與私有服務（server/index.js）共用。close() 先收尾同步的在途請求再關庫。
// root：mes.config.json 所在的資料夾（MES_ADAPTER=http 用）；log：{ info, warn }
export function openProduction({ dir, root, env, log }) {
  mkdirSync(dir, { recursive: true });
  const mes = createMes(env, { root, dir }); // MES_ADAPTER=http 沒設定就在這裡丟錯，服務起不來
  const path = join(dir, 'production.sqlite');
  const ledger = new ProductionLedger({ path, mes, adapter: env.MES_ADAPTER || 'mock' });
  const control = new ControlLease({ path });
  const sync = startSync(ledger, path, syncConfig(env), log);
  return { ledger, control, sync, async close() {
    await sync.stop?.();
    control.close();
    ledger.close();
    mes.close();
  } };
}

// 設定齊全才開同步。批次帳提交新事件就通知它；關閉時先停同步（收尾在途請求）再關兩條 SQLite 連線
function startSync(ledger, path, config, logger) {
  if (!config.ok) {
    if (config.enabled) logger.warn(`[hermes-sync] 沒有啟動：${config.problem}`);
    return syncOff(config);
  }
  const store = new SyncStore({ path });
  const sync = createHermesSync({ store, transport: httpTransport(config), source: config.source, destination: config.destination,
    log: (...args) => logger.warn(`[hermes-sync] ${args.map(a => a?.message ?? a).join(' ')}`) });
  const unsubscribe = ledger.subscribe(() => sync.notify());
  sync.start();
  logger.info(`[hermes-sync] 來源 ${config.source} → ${config.destination}`);
  let stopped = null;
  const stop = async () => { unsubscribe(); await sync.stop(); store.close(); };
  return { ...sync, stop: () => (stopped ??= stop()) };
}
