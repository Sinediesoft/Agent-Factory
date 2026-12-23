// /production/* 用戶端的契約（P8-4）：每個方法打哪個路由、帶什麼 body，回覆與錯誤長什麼樣。
// 驅動端、生產列與演練工具都靠這個形狀；網路斷了或回的不是 JSON 時不丟例外，回原因代碼。
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { MockMes } from '../services/mes/mock-mes.js';
import { ProductionLedger } from '../services/production/store.js';
import { ledgerClient, productionClient } from '../src/production-client.js';
import { createProductionDriver } from '../src/production-driver.js';
import { productionRoutes } from '../src/production-server.js';
import { input } from './production-harness.js';

const JSON_HEADERS = { 'content-type': 'application/json' };
function recorder(reply = { status: 200, json: async () => ({ ok: true }) }) {
  const calls = [];
  const fetch = async (url, init) => { calls.push({ url, ...init }); return typeof reply === 'function' ? reply() : reply; };
  return { calls, fetch };
}

test('each client method calls its route with the documented method and JSON body', async () => {
  const { calls, fetch } = recorder(), api = productionClient({ base: 'http://h/production', fetch });
  const body = { a: 1 };
  const cases = [
    [() => api.live(), 'GET', '/live'],
    [() => api.command('start', body), 'POST', '/commands/start', body],
    [() => api.status(), 'GET', '/status'],
    [() => api.status('prod-20261223-001'), 'GET', '/status?run=prod-20261223-001'],
    [() => api.status('a b&c'), 'GET', '/status?run=a%20b%26c'],
    [() => api.sync(body), 'POST', '/sync', body],
    [() => api.list(), 'GET', '/runs'],
    [() => api.latest(), 'GET', '/runs/latest'],
    [() => api.get('prod-20261223-001'), 'GET', '/runs/prod-20261223-001'],
    [() => api.verify(body), 'POST', '/plans/verify', body],
    [() => api.create(body), 'POST', '/runs', body],
    [() => api.event('prod-20261223-001', body), 'POST', '/runs/prod-20261223-001/events', body],
    [() => api.mes('prod-20261223-001', 'track_in', body), 'POST', '/runs/prod-20261223-001/mes/track_in', body],
    [() => api.mes('prod-20261223-001', 'publish_schedule'), 'POST', '/runs/prod-20261223-001/mes/publish_schedule', {}],
  ];
  for (const [call] of cases) await call();
  assert.deepEqual(calls, cases.map(([, method, path, sent]) => ({ url: 'http://h/production' + path, method,
    body: sent && JSON.stringify(sent), headers: sent ? JSON_HEADERS : {} })));
});

test('the base defaults to the same-origin /production prefix', async () => {
  const { calls, fetch } = recorder();
  await productionClient({ fetch }).get('prod-1');
  assert.equal(calls[0].url, '/production/runs/prod-1');
});

test('a reply keeps the HTTP status beside the JSON fields, success or refusal', async () => {
  const ok = await productionClient({ fetch: recorder({ status: 201, json: async () => ({ ok: true, run: { id: 'r' } }) }).fetch }).create({});
  assert.deepEqual(ok, { status: 201, ok: true, run: { id: 'r' } });
  const refused = await productionClient({ fetch: recorder({ status: 409, json: async () => ({ ok: false, code: 'conflict' }) }).fetch }).event('r', {});
  assert.deepEqual(refused, { status: 409, ok: false, code: 'conflict' });
});

test('a reply that is not JSON is bad_response, an unreachable service is offline; neither throws', async () => {
  const html = await productionClient({ fetch: recorder({ status: 502, json: async () => { throw new SyntaxError('<html>'); } }).fetch }).list();
  assert.deepEqual(html, { status: 502, ok: false, code: 'bad_response' });
  const down = await productionClient({ fetch: async () => { throw new TypeError('fetch failed'); } }).get('r');
  assert.deepEqual(down, { status: 0, ok: false, code: 'offline', message: 'fetch failed' });
});

// HTTP 與直連批次帳（server/runner.js）是驅動端可以互換的兩種來源：同一份輸入、同一個固定時鐘，
// 批號、版次、事件序號、交易與拒絕原因都要一樣。HTTP 多帶的 status 不比
async function source(t, kind) {
  const clock = { now: Date.parse('2026-12-23T01:00:00Z') }, mes = new MockMes({ timeoutMs: 60 });
  const ledger = new ProductionLedger({ mes, timeoutMs: 60, leaseMarginMs: 40, now: () => clock.now });
  t.after(() => { ledger.close(); mes.close(); });
  if (kind === 'direct') return { clock, ledger, api: ledgerClient(ledger) };
  const routes = productionRoutes(ledger), server = createServer((req, res) => routes(req, res, () => { res.statusCode = 404; res.end(); }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { clock, ledger, api: productionClient({ base: `http://127.0.0.1:${server.address().port}/production` }) };
}
const plain = reply => { const { status, ...rest } = JSON.parse(JSON.stringify(reply)); return rest; };

async function script(env, body) {
  const d = createProductionDriver({ api: env.api, now: () => env.clock.now });
  d.setRate(1e6);
  const run = await d.create(body);
  const replies = [await env.api.create(body)]; // 同一個核准再送一次
  await d.start();
  while (d.status() === 'running') { env.clock.now += 100; d.advance(env.clock.now); await d.settled(); }
  const id = run.id, op = run.revisions[0].operations[0], { events } = d.batch;
  for (const call of [
    () => env.api.get('prod-19990101-001'),
    () => env.api.event(id, { ...events.find(e => e.type === 'production.started'), seq: undefined }),
    () => env.api.event(id, { type: 'mes.track_in', event_id: `${id}:x`, sim_tick: 0 }),
    () => env.api.event(id, { type: 'production.started', event_id: 'elsewhere:1', sim_tick: 0 }),
    () => env.api.event(id, { type: 'interlock.raised', event_id: `${id}:late`, sim_tick: 1, reason: 'mismatch', production_run_id: id,
      order_id: run.orderId, schedule_revision: 1 }),
    () => env.api.mes(id, 'nope', {}),
    () => env.api.mes(id, 'track_in', { operation_id: 'nope' }),
    () => env.api.mes(id, 'track_in', { operation_id: op.id }),
    () => env.api.mes(id, 'get_dispatch', { operation_id: op.id }),
    () => env.api.create({ ...body, scenario: { ...body.scenario, seed: 2 } }),
    () => env.api.latest(),
  ]) replies.push(await call());
  // 歷史清單只有 HTTP 有（畫面用）：跟批次帳直接查的逐筆相同
  const list = env.api.list ? plain(await env.api.list()).runs : env.ledger.listRuns();
  return { run: plain(run), view: plain(await env.api.get(id)), replies: replies.map(plain), list };
}

test('HTTP and the direct ledger give the same batch, events, transactions and refusals for the same input', async t => {
  const body = input('SO-002'), http = await script(await source(t, 'http'), body), direct = await script(await source(t, 'direct'), body);
  assert.equal(direct.view.state.status, 'completed');
  assert.deepEqual([direct.view.state.counts.trackIn, direct.view.transactions.length], [18, 37]);
  assert.ok(direct.view.transactions.every(x => x.state === 'confirmed'));
  assert.deepEqual(direct.replies.map(r => r.ok === false ? r.code : r.replayed ? 'replayed' : 'ok'),
    ['replayed', 'not_found', 'replayed', 'not_local', 'bad_request', 'final', 'bad_request', 'unknown_operation', 'replayed', 'ok',
      'approval_conflict', 'ok']);
  assert.deepEqual([direct.replies.at(-1).id, direct.list.map(r => [r.id, r.status, r.done])], [direct.run.id, [[direct.run.id, 'completed', 6]]]);
  assert.deepEqual(http.run, direct.run);
  assert.deepEqual(http.view, direct.view);
  assert.deepEqual(http.replies, direct.replies);
  assert.deepEqual(http.list, direct.list);
});
