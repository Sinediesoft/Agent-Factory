// 控制權（P7-3）：編號、接手、逾期與重新載入，以及瀏覽器端怎麼帶編號。
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlLease, controlGate } from '../services/production/control.js';
import { MockMes } from '../services/mes/mock-mes.js';
import { ProductionLedger } from '../services/production/store.js';
import { createControl, tabHolder } from '../src/control.js';
import { productionClient } from '../src/production-client.js';
import { createProductionDriver } from '../src/production-driver.js';
import { productionRoutes } from '../src/production-server.js';
import { createRemoteProduction } from '../src/remote-production.js';
import { frames, input } from './production-harness.js';

test('each acquire, takeover and reload gets a new number, and the log keeps how each one ended', t => {
  const dir = mkdtempSync(join(tmpdir(), 'control-')), path = join(dir, 'c.sqlite'), fake = { now: 1000 };
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const open = () => new ControlLease({ path, now: () => fake.now, leaseMs: 100 });
  let c = open();
  assert.equal(c.acquire({ holder: 'a', who: 'op@example.com' }).control.epoch, 1);
  assert.deepEqual([c.acquire({ holder: 'b' }).code, c.check(1), c.check(2).code], ['control_held', null, 'control_lost']);
  assert.equal(c.acquire({ holder: 'a' }).control.epoch, 2);
  assert.equal(c.acquire({ holder: 'b', take: true }).control.epoch, 3);
  assert.equal(c.renew(2).code, 'control_lost');
  c.close(); c = open(); // 服務重啟：租約照舊，編號接著往上
  assert.equal(c.check(3), null);
  fake.now += 90;
  assert.equal(c.renew(3).ok, true);
  fake.now += 101;
  assert.deepEqual([c.check(3).code, c.renew(3).code, c.current()], ['control_expired', 'control_expired', null]);
  assert.equal(c.acquire({ holder: 'c' }).control.epoch, 4);
  assert.deepEqual(c.history().map(r => [r.holder, r.renewals, r.ended_by]), [['a', 0, 'reload'], ['a', 0, 'takeover'], ['b', 1, 'expired'], ['c', 0, null]]);
  for (const holder of [undefined, '', 'x'.repeat(101), 3]) assert.equal(c.acquire({ holder }).code, 'bad_request');
  c.close();
});

// 開發版的服務：瀏覽器推進，寫入都要帶編號
async function service(t) {
  const fake = { now: Date.parse('2026-12-22T02:00:00Z') }, now = () => fake.now, mes = new MockMes(), seen = [];
  const ledger = new ProductionLedger({ mes, now }), control = new ControlLease({ now });
  const gate = controlGate(control), routes = productionRoutes(ledger, undefined, { control });
  const server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url} #${req.headers['x-control-epoch'] ?? '-'}`);
    gate(req, res, () => routes(req, res, () => { res.statusCode = 418; res.end('{}'); }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); ledger.close(); mes.close(); control.close(); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const tab = async holder => {
    const c = createControl({ holder, base: `${origin}/production` });
    await c.start();
    return { control: c, api: productionClient({ base: `${origin}/production`, fetch: c.fetch }) };
  };
  return { fake, ledger, lease: control, seen, tab, origin };
}

test('a stale number cannot create, report, dispose, send images or return tool results', async t => {
  const env = await service(t), a = await env.tab('a'), b = await env.tab('b');
  assert.deepEqual([a.control.held, b.control.held, b.control.current.epoch], [true, false, 1]);
  const { run } = await a.api.create(input('SO-001'));
  await b.control.take();
  const before = env.ledger.head().version;
  const raw = (method, path) => fetch(env.origin + path, { method, headers: { 'x-control-epoch': '1' }, ...(method !== 'GET' && { body: '{}' }) }).then(r => r.status);
  for (const path of ['/production/runs', `/production/runs/${run.id}/events`, `/production/runs/${run.id}/mes/publish_schedule`,
    '/production/commands/resume', '/vision/read?run=x', '/hermes/conversations/c/messages', '/hermes/runs/r/tool-results/c'])
    assert.equal(await raw('POST', path), 409, path);
  assert.equal(await raw('PUT', '/hermes/queue'), 409);
  assert.equal(await raw('POST', '/hermes/runs/r/stop'), 418, '停止 Hermes 不擋');
  assert.equal(await raw('GET', '/vision/status'), 418);
  assert.equal(env.ledger.head().version, before);
  assert.equal((await b.api.mes(run.id, 'publish_schedule', {})).ok, true);
});

test('an expired number is replaced and the refused write is sent once more; a superseded one turns read-only and is not', async t => {
  const env = await service(t), a = await env.tab('a'), b = await env.tab('b'), flips = [];
  a.control.subscribe(e => e.flipped && flips.push(e.held));
  env.fake.now += 60000;
  assert.equal((await a.api.create(input('SO-001'))).ok, true);
  assert.equal(a.control.current.epoch, 2);
  assert.equal(env.ledger.listRuns().length, 1);
  await b.control.take();
  const from = env.seen.length;
  assert.equal((await a.api.create(input('SO-002'))).code, 'control_lost');
  assert.deepEqual([a.control.held, flips, env.ledger.listRuns().length], [false, [false], 1]);
  assert.deepEqual(env.seen.slice(from), ['POST /production/runs #2']);
  env.fake.now += 60000; // b 也逾期了：a 不會自動搶回
  assert.equal((await a.api.create(input('SO-002'))).code, 'control_lost');
  assert.equal(env.lease.current(), null);
});

test('a duplicated tab gets its own identity while a reload keeps it', async () => {
  const held = new Set(), storage = () => { const m = new Map(); return { getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) }; };
  const locks = { request: async (name, { signal }, fn) => {
    // AbortSignal.timeout 的計時器不會讓 Node 保持執行，等待時另開一個，否則 Node 22 會提早結束測試
    if (held.has(name)) return new Promise((_, reject) => {
      const alive = setTimeout(() => {}, 5000);
      signal.addEventListener('abort', () => { clearTimeout(alive); reject(signal.reason); });
    });
    held.add(name); fn();
  } };
  let n = 0;
  const options = store => ({ storage: store, locks, waitMs: 10, newId: () => `tab-${++n}` });
  const first = storage(), id = await tabHolder(options(first)), copy = storage();
  copy.setItem('agentFactory.tab.v1', id);
  assert.notEqual(await tabHolder(options(copy)), id);
  held.clear();
  assert.equal(await tabHolder(options(first)), id);
});

test('a second development tab follows without stopping the batch; taking over stops it once and shuts out the first', async t => {
  const env = await service(t), a = await env.tab('a');
  const driver = createProductionDriver({ api: a.api, now: () => env.fake.now });
  await driver.create(input('SO-003'));
  await driver.start();
  driver.setRate(1e6);
  await frames(driver, env.fake, { until: () => driver.batch.state.counts.trackOut >= 5 });
  const seq = driver.batch.state.seq;

  const b = await env.tab('b'), view = createRemoteProduction({ api: b.api, control: b.control });
  await view.restore();
  await view.poll();
  assert.deepEqual([view.status(), view.batch.state.seq, view.clock.tick], ['running', seq, driver.batch.state.tick]);
  assert.match(view.applyBlock(), /唯讀/);
  assert.equal(await view.create(input('SO-001')), null);
  await view.terminate('operator', { operator: 'x' });
  assert.equal(env.ledger.getRun(driver.batch.run.id).state.seq, seq, '唯讀分頁沒有寫入');

  await b.control.take(); // 開發版接手後重新載入：新的驅動端接回，記一次停線
  const next = createProductionDriver({ api: b.api, now: () => env.fake.now });
  await next.restore();
  assert.deepEqual([next.status(), next.batch.state.interlock.reason, next.batch.state.seq], ['stopped', 'page_reload', seq + 1]);
  for (let i = 0; i < 5; i++) { env.fake.now += 100; driver.advance(env.fake.now); await driver.settled(); }
  assert.equal(env.ledger.getRun(next.batch.run.id).state.seq, seq + 1, '舊分頁寫不進去');
  assert.equal(a.control.held, false);
});
