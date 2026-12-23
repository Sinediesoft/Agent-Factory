// 正式批次測試共用：起真的 HTTP 中介（批次帳＋MockMes），驅動端經 productionClient（production-client.js）跑整批。
// 批次帳與驅動端共用假時鐘（重試間隔），MockMes 的逾時用真的短逾時。
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { MockMes } from '../services/mes/mock-mes.js';
import { ProductionLedger } from '../services/production/store.js';
import { ORDERS } from '../src/config.js';
import { factoryConfig, restoreFactoryLayout } from '../src/factory-layout.js';
import { productionClient } from '../src/production-client.js';
import { createProductionDriver } from '../src/production-driver.js';
import { batchInput } from '../src/plan-approval.js';
import { restorePlan } from '../src/plan-state.js';
import { FINAL, nextAction } from '../src/production-run.js';
import { productionRoutes } from '../src/production-server.js';
import { BASELINE } from '../src/scenario-readings.js';
import { buildSimulation } from '../src/sim.js';

export const TIMEOUT = 60;
const sims = new Map();
export const simOf = orderId => sims.get(orderId) ?? sims.set(orderId, buildSimulation(factoryConfig(restoreFactoryLayout(null), ORDERS[orderId]))).get(orderId);
// 出廠布局的核准內容，跟畫面套用後送的一樣。layout: false 是 P3-6 以前沒帶布局的舊批次，也沒有核准
export function input(orderId, scenario = BASELINE, { layout = true } = {}) {
  const { applied } = restorePlan(null);
  const out = batchInput({ ...applied, orderId, recipeVersion: ORDERS[orderId].recipe.version }, simOf(orderId),
    { approvalId: crypto.randomUUID(), scenario });
  if (layout) return out;
  const { layout: _, resources, approval, ...old } = out;
  return old;
}

// path：批次帳的 SQLite 檔（預設在記憶體裡；同步測試要另開連線讀同一個檔）
export async function setup(t, { path } = {}) {
  const fake = { now: Date.parse('2026-12-19T02:00:00Z') };
  const mes = new MockMes({ timeoutMs: TIMEOUT });
  const ledger = new ProductionLedger({ path, mes, timeoutMs: TIMEOUT, leaseMarginMs: 40, now: () => fake.now });
  const routes = productionRoutes(ledger);
  const server = createServer((req, res) => routes(req, res, () => { res.statusCode = 418; res.end(); }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); ledger.close(); mes.close(); });
  const client = productionClient({ base: `http://127.0.0.1:${server.address().port}/production` });
  // 沒有核准的是手工拼的時刻表或舊批次，伺服器重算一定不符，直接寫進批次帳
  const api = { ...client, http: client, create: body => body.approval ? client.create(body) : Promise.resolve(ledger.createRun(body)) };
  // options：驅動端的 reader、prepare、readTimeoutMs（P4-3），沒給用情境假讀值、相機馬上就緒
  const driver = (onChange, options = {}) => {
    const d = createProductionDriver({ api, now: () => fake.now, onChange, ...options });
    d.clock.rate = 1e6;
    return d;
  };
  return { fake, api, driver, ledger };
}

// 畫面幀：每幀假時鐘走 100 毫秒。每幀檢查時鐘沒有越過下一道還沒過的關卡
export async function frames(d, fake, { until = () => false, max = 20000, onFrame = () => {} } = {}) {
  for (let i = 0; i < max; i++) {
    if (until()) return i;
    fake.now += 100;
    const tick = d.advance(fake.now);
    if (d.status() === 'running') {
      const gate = nextAction(d.batch.run, d.batch.state)?.tick ?? d.clock.durationTicks;
      assert.ok(tick <= gate, `時鐘 ${tick} 越過關卡 ${gate}`);
    }
    onFrame(i);
    await d.settled();
  }
  throw new Error('批次沒有結束');
}
export const ended = d => () => FINAL.has(d.status()) || d.status() === 'stopped';

// 讓批次帳寫到一半空間不足。頁數上限只對設定它的那條連線有效，所以在 open() 同步建帳時認出建 runs 表的連線。
// 回 open() 的結果與 fill（檔案不能再長大，要新頁的寫入就空間不足）、free（還原上限）、inTransaction
export function ledgerDisk(open) {
  const exec = DatabaseSync.prototype.exec;
  let db, value;
  DatabaseSync.prototype.exec = function (sql) {
    if (sql.includes('create table if not exists runs (')) db ??= this;
    return exec.call(this, sql);
  };
  try { value = open(); } finally { DatabaseSync.prototype.exec = exec; }
  const { max_page_count: max } = db.prepare('pragma max_page_count').get();
  return { value, inTransaction: () => db.isTransaction,
    fill: () => db.exec(`pragma max_page_count = ${db.prepare('pragma page_count').get().page_count}`),
    free: () => db.exec(`pragma max_page_count = ${max}`) };
}
