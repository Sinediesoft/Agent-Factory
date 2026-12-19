// 正式批次的驅動端（P3-3；CR-08）：起真的 HTTP 中介（批次帳＋MockMes），驅動端經 productionClient 跑整批。
// 批次帳與驅動端共用假時鐘（重試間隔），MockMes 的逾時用真的短逾時。
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { performance } from 'node:perf_hooks';
import { MockMes } from '../services/mes/mock-mes.js';
import { ProductionLedger } from '../services/production/store.js';
import { ORDERS } from '../src/config.js';
import { factoryConfig, restoreFactoryLayout } from '../src/factory-layout.js';
import { FINAL, createProductionDriver, gateStatuses, productionClient } from '../src/production-driver.js';
import { newRun, nextAction } from '../src/production-run.js';
import { productionRoutes } from '../src/production-server.js';
import { BASELINE } from '../src/scenario-readings.js';
import { buildSimulation } from '../src/sim.js';

const TIMEOUT = 60;
const sims = new Map();
const simOf = orderId => sims.get(orderId) ?? sims.set(orderId, buildSimulation(factoryConfig(restoreFactoryLayout(null), ORDERS[orderId]))).get(orderId);
function input(orderId, scenario = BASELINE) {
  const { id, date, ...rest } = newRun({ id: 'x', orderId, date: 'x', sim: simOf(orderId), scenario });
  return rest;
}

async function setup(t) {
  const fake = { now: Date.parse('2026-12-19T02:00:00Z') };
  const mes = new MockMes({ timeoutMs: TIMEOUT });
  const ledger = new ProductionLedger({ mes, timeoutMs: TIMEOUT, leaseMarginMs: 40, now: () => fake.now });
  const routes = productionRoutes(ledger);
  const server = createServer((req, res) => routes(req, res, () => { res.statusCode = 418; res.end(); }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); ledger.close(); mes.close(); });
  const api = productionClient({ base: `http://127.0.0.1:${server.address().port}/production` });
  const driver = (onChange) => {
    const d = createProductionDriver({ api, now: () => fake.now, onChange });
    d.clock.rate = 1e6;
    return d;
  };
  return { fake, api, driver, ledger };
}

// 畫面幀：每幀假時鐘走 100 毫秒。每幀檢查時鐘沒有越過下一道還沒過的關卡
async function frames(d, fake, { until = () => false, max = 20000, onFrame = () => {} } = {}) {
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
const ended = d => () => FINAL.has(d.status()) || d.status() === 'stopped';

test('the driver runs each order through every gate: SO-001 42, SO-002 18, SO-003 24 track-ins and outs, one MES record each', async t => {
  const env = await setup(t);
  for (const [orderId, gates] of [['SO-001', 42], ['SO-002', 18], ['SO-003', 24]]) {
    const d = env.driver();
    const run = await d.create(input(orderId));
    assert.equal(d.status(), 'ready');
    assert.equal(d.batch.state.published, 1, '第 1 版派工 MES 確認後才就緒');
    assert.equal(d.locked(), false, '就緒時還能試播');
    const t0 = performance.now();
    await d.start();
    assert.equal(d.locked(), true);
    assert.match(d.applyBlock(), /生產中/);
    await frames(d, env.fake, { until: ended(d) });
    const ms = performance.now() - t0;
    const { state, events, transactions } = d.batch;
    assert.equal(state.status, 'completed', orderId);
    assert.equal(state.fault, null);
    assert.deepEqual([state.counts.trackIn, state.counts.trackOut, state.counts.recognition.match], [gates, gates, gates]);
    assert.equal(state.done.length, ORDERS[orderId].quantity);
    assert.equal(transactions.length, 1 + gates * 2, '派工發布一筆，每道關卡一筆');
    assert.ok(transactions.every(x => x.state === 'confirmed'));
    assert.equal(events.length, 1 + 1 + gates * 3 + 1);
    assert.equal(d.clock.tick, d.clock.durationTicks);
    assert.equal(d.history[0].id, run.id);
    t.diagnostic(`${orderId}：${gates * 2} 道關卡，經 HTTP 整批 ${Math.round(ms)} 毫秒`);
  }
});

test('reviewing a finished batch moves the clock freely and writes nothing', async t => {
  const env = await setup(t);
  const d = env.driver();
  await d.create(input('SO-002'));
  d.seek(500);
  assert.equal(d.clock.tick, 0, '就緒時不能跳時');
  await d.start();
  d.seek(500);
  assert.equal(d.clock.tick, 0, '生產中不能跳時');
  await frames(d, env.fake, { until: ended(d) });
  const count = d.batch.events.length;
  d.seek(100);
  assert.equal(d.clock.tick, 100);
  d.play();
  await frames(d, env.fake, { until: () => d.clock.tick >= d.clock.durationTicks });
  d.seek(0);
  for (let i = 0; i < 5; i++) { env.fake.now += 100; d.advance(env.fake.now); await d.settled(); }
  const reloaded = env.driver();
  await reloaded.restore();
  assert.equal(reloaded.batch.events.length, count, '回看不產生事件');
  assert.equal(reloaded.status(), 'completed');
  assert.equal(reloaded.locked(), false);
});

test('the clock waits at the gate while MES times out, shows the attempt, and records the track-in once', async t => {
  const env = await setup(t);
  const first = input('SO-002').revisions[0].operations.reduce((a, b) => b.start < a.start ? b : a);
  const scenario = { name: 'mes_timeout', seed: 1, inject: [{ kind: 'mes_timeout', at: { piece: first.piece, step: first.step }, call: 'track_in', times: 1 }] };
  const d = env.driver();
  await d.create(input('SO-002', scenario));
  await d.start();
  const seen = [];
  await frames(d, env.fake, { until: () => d.batch.state.operations[first.id].trackIn, onFrame: () => {
    if (d.wait) seen.push({ text: d.wait.text, tick: d.clock.tick });
  } });
  assert.ok(seen.some(w => w.text === `等待 MES 進站確認 ${first.id}，第 2 次`), JSON.stringify(seen.slice(0, 4)));
  assert.ok(seen.every(w => w.tick <= first.start), '等待中時鐘停在關卡');
  assert.deepEqual(gateStatuses(d.batch.run, d.batch.state, first.end), { [first.station]: 'awaiting_track_out' });
  await frames(d, env.fake, { until: ended(d) });
  assert.equal(d.status(), 'completed');
  assert.equal(d.batch.transactions.filter(x => x.event_id.endsWith(`${first.id}:track_in`)).length, 1);
  assert.equal((await env.api.get(d.batch.run.id)).events.filter(e => e.type === 'mes.track_in' && e.operation_id === first.id).length, 1);
});

test('a reload mid-batch becomes a stop; resume reconciles the open transaction and the batch finishes once per gate', async t => {
  const env = await setup(t);
  const d = env.driver();
  await d.create(input('SO-003'));
  await d.start();
  await frames(d, env.fake, { until: () => d.batch.state.counts.trackOut >= 5 });
  const before = d.batch.state;
  // 重整：舊分頁的驅動端不再動，新分頁從批次帳接回
  const again = env.driver();
  await again.restore();
  assert.equal(again.status(), 'stopped');
  assert.equal(again.batch.state.interlock.reason, 'page_reload');
  assert.equal(again.batch.state.tick, before.tick);
  assert.equal(again.clock.tick, before.tick, '時鐘停在最後一個入帳的關卡');
  assert.equal(again.locked(), true);
  again.seek(0);
  assert.equal(again.clock.tick, before.tick, '停線時不能跳時');
  for (let i = 0; i < 5; i++) { env.fake.now += 100; again.advance(env.fake.now); await again.settled(); }
  assert.equal(again.batch.state.seq, before.seq + 1, '停線中不送事件');
  await again.resume();
  assert.equal(again.status(), 'running');
  await frames(again, env.fake, { until: ended(again) });
  const { state, transactions } = again.batch;
  assert.equal(state.status, 'completed');
  assert.deepEqual([state.counts.trackIn, state.counts.trackOut], [24, 24]);
  assert.equal(transactions.length, 1 + 48);
});

test('exhausted MES retries stop the line; terminating ends the batch, counts no unfinished piece as done, and allows applying again', async t => {
  const env = await setup(t);
  const first = input('SO-002').revisions[0].operations.reduce((a, b) => b.start < a.start ? b : a);
  const scenario = { name: 'mes_down', seed: 1, inject: [{ kind: 'mes_timeout', at: { piece: first.piece, step: first.step }, call: 'track_in', times: 99 }] };
  const d = env.driver();
  const stopped = await d.create(input('SO-002', scenario));
  await d.start();
  await frames(d, env.fake, { until: ended(d) });
  assert.equal(d.status(), 'stopped');
  assert.equal(d.batch.state.interlock.reason, 'mes_failed');
  assert.equal(d.batch.state.interlock.operation_id, first.id);
  assert.match(d.applyBlock(), /停線中/);
  await d.resume();
  assert.equal(d.status(), 'stopped', '待確認交易沒結清不能恢復');
  assert.match(d.error, /還沒確認/);
  await d.terminate();
  assert.equal(d.status(), 'terminated');
  assert.deepEqual(d.batch.state.done, []);
  assert.equal(d.applyBlock(), null);
  // 再生產一批：新代號，前一批留在歷史
  const next = await d.create(input('SO-002'));
  assert.notEqual(next.id, stopped.id);
  assert.deepEqual(d.history.map(h => h.status), ['ready', 'terminated']);
});

test('a ready batch that was never started is ended when a new layout is applied', async t => {
  const env = await setup(t);
  const d = env.driver();
  const a = await d.create(input('SO-001'));
  const b = await d.create(input('SO-002'));
  assert.notEqual(a.id, b.id);
  assert.deepEqual(d.history.map(h => [h.id, h.status]), [[b.id, 'ready'], [a.id, 'terminated']]);
});

// 出廠與多臂測試布局都沒有兩道關卡落在同一個 tick（主企劃 7.1 第 3 點）。批次快照只是資料：
// 把 SO-002 兩件第一道工序（不同站）的進站點對齊，經真的中介跑
function sameTickInput(scenario = BASELINE) {
  const data = input('SO-002', scenario), ops = data.revisions[0].operations;
  const firsts = ops.filter(op => op.index === 1).sort((a, b) => a.start - b.start);
  const a = firsts[0], b = firsts.find(op => op.station !== a.station);
  b.start = a.start;
  return { data, a, b };
}
const kinds = (events, ids) => events.filter(e => ids.includes(e.operation_id)).map(e => `${e.type}:${e.operation_id}`);

test('two gates on one tick are both read before either tracks in', async t => {
  const env = await setup(t);
  const { data, a, b } = sameTickInput();
  const d = env.driver();
  await d.create(data);
  await d.start();
  await frames(d, env.fake, { until: () => d.batch.state.operations[b.id].trackIn && d.batch.state.operations[a.id].trackIn });
  const order = kinds(d.batch.events, [a.id, b.id]);
  const firstTrack = order.findIndex(k => k.startsWith('mes.track_in'));
  assert.deepEqual(order.slice(0, firstTrack).map(k => k.split(':')[0]).sort(), ['recognition.completed', 'recognition.completed']);
  assert.deepEqual(order.slice(firstTrack, firstTrack + 2).map(k => k.split(':')[0]), ['mes.track_in', 'mes.track_in']);
  await frames(d, env.fake, { until: ended(d) });
  assert.equal(d.status(), 'completed');
});

test('a wrong piece on one of two same-tick gates stops the line before the other tracks in', async t => {
  const env = await setup(t);
  const probe = sameTickInput();
  const swap = { kind: 'swap', at: { piece: probe.b.piece, step: probe.b.step }, actual_piece: probe.a.piece };
  const { data, a, b } = sameTickInput({ name: 'swap', seed: 1, inject: [swap] });
  const d = env.driver();
  await d.create(data);
  await d.start();
  await frames(d, env.fake, { until: ended(d) });
  assert.equal(d.status(), 'stopped');
  assert.deepEqual([d.batch.state.interlock.reason, d.batch.state.interlock.operation_id], ['mismatch', b.id]);
  assert.equal(d.batch.state.operations[a.id].trackIn, false, '同一 tick 的正常進站不送');
  assert.equal(d.batch.transactions.filter(x => x.method === 'track_in').length, 0);
  assert.equal(d.clock.tick, a.start);
  assert.deepEqual(d.gates(a.start), { [a.station]: 'awaiting_track_in', [b.station]: 'awaiting_recognition' });
});
