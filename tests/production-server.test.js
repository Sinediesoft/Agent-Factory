// 批次帳與中介路由（P3-2；CR-02、CR-05）：起真的 HTTP 伺服器，背後是 ProductionLedger 與 MockMes。
// 批次帳的時鐘（lease、重試間隔）用假時鐘，MockMes 的逾時用真的短逾時。
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { MockMes } from '../services/mes/mock-mes.js';
import { ProductionLedger } from '../services/production/store.js';
import { ORDERS } from '../src/config.js';
import { factoryConfig, restoreFactoryLayout } from '../src/factory-layout.js';
import { DEFAULT_SETTINGS, makeEvent, newRun, nextAction } from '../src/production-run.js';
import { productionRoutes } from '../src/production-server.js';
import { judge } from '../src/recognition.js';
import { BASELINE, readingFor } from '../src/scenario-readings.js';
import { buildSimulation } from '../src/sim.js';

const TIMEOUT = 60; // MockMes 單次逾時（毫秒）
const START = Date.parse('2026-12-19T02:00:00Z');

const sims = new Map();
const simOf = orderId => sims.get(orderId) ?? sims.set(orderId, buildSimulation(factoryConfig(restoreFactoryLayout(null), ORDERS[orderId]))).get(orderId);
// 瀏覽器送來建批次的內容：newRun 去掉 id 與 date
function input(orderId, scenario = BASELINE) {
  const { id, date, ...rest } = newRun({ id: 'x', orderId, date: 'x', sim: simOf(orderId), scenario });
  return rest;
}
const firstOp = orderId => input(orderId).revisions[0].operations.reduce((a, b) => b.start < a.start ? b : a);
const timeoutAt = (op, call = 'track_in', times = 1) =>
  ({ name: 'mes_timeout', seed: 1, inject: [{ kind: 'mes_timeout', at: { piece: op.piece, step: op.step }, call, times }] });

// 一套「dev server」：批次帳與 MES 各一個 SQLite 檔。restart() 關掉中介再用同一個檔開回來，MES 不動（它是外部系統）
async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'production-'));
  const clock = { now: START };
  const mes = new MockMes({ path: join(dir, 'mes.sqlite'), timeoutMs: TIMEOUT });
  let server, ledger;
  const open = async () => {
    ledger = new ProductionLedger({ path: join(dir, 'production.sqlite'), mes, timeoutMs: TIMEOUT, leaseMarginMs: 40, now: () => clock.now });
    const routes = productionRoutes(ledger);
    server = createServer((req, res) => routes(req, res, () => { res.statusCode = 418; res.end(); }));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  };
  const close = () => { server.closeAllConnections(); server.close(); ledger.close(); };
  await open();
  t.after(() => { close(); mes.close(); rmSync(dir, { recursive: true, force: true }); });
  const call = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/production${path}`, {
      method, headers: body ? { 'content-type': 'application/json' } : {}, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const api = {
    clock, mes, get: path => call('GET', path), post: (path, body = {}) => call('POST', path, body),
    restart: async () => { close(); await open(); },
    batch: async id => (await api.get(`/runs/${id}`)).body,
    // 本機事件：照 makeEvent 組，seq 給「下一筆」（批次帳會自己給號）
    event: async (id, type, fields = {}) => {
      const { run, state } = await api.batch(id);
      return api.post(`/runs/${id}/events`, makeEvent(run, state.seq + 1, type, { sim_tick: state.tick, ...fields }));
    },
    mesCall: (id, method, body) => api.post(`/runs/${id}/mes/${method}`, body),
  };
  return api;
}

// 建批次、MES 確認第 1 版、開始生產
async function started(api, orderId = 'SO-002', scenario = BASELINE) {
  const { body } = await api.post('/runs', input(orderId, scenario));
  assert.equal((await api.mesCall(body.run.id, 'publish_schedule')).status, 200);
  assert.equal((await api.event(body.run.id, 'production.started', { sim_tick: 0 })).status, 200);
  return body.run.id;
}

// 驅動端的一步（P3-3 的 production-driver 會做同樣的事）：照 nextAction 讀值、送事件或代打 MES
async function step(api, id) {
  const { run, state } = await api.batch(id), action = nextAction(run, state);
  if (!action) return { action, state };
  const { kind, tick, operation } = action;
  let reply;
  if (kind === 'read') {
    const reading = readingFor({ scenario: run.scenario, operation, attempt: action.attempt, code: run.recipeCode, date: run.date });
    const { result } = judge(reading, { code: run.recipeCode, piece: operation.piece, date: run.date }, run.settings.thresholds);
    reply = await api.event(id, 'recognition.completed', { sim_tick: tick, operation_id: operation.id, attempt: action.attempt,
      station: operation.station, step: operation.step, expected_piece: operation.piece, reading, result });
  } else if (kind === 'interlock') reply = await api.event(id, 'interlock.raised', { sim_tick: tick, operation_id: operation.id, reason: action.reason });
  else if (kind === 'complete') reply = await api.event(id, 'production.completed', { sim_tick: tick });
  else reply = await api.mesCall(id, kind, { operation_id: operation.id });
  return { action, reply };
}
// 走到某一步之前停下：until(action) 為真時不做那一步
async function driveUntil(api, id, until = () => false) {
  for (let guard = 0; guard < 2000; guard++) {
    const { run, state } = await api.batch(id), action = nextAction(run, state);
    if (!action || until(action)) return action;
    const { reply } = await step(api, id);
    assert.equal(reply.status, 200, `${action.kind} ${action.operation?.id}: ${JSON.stringify(reply.body)}`);
  }
  throw new Error('batch did not settle');
}
const genealogy = async (api, id, piece) => (await api.mes.get_genealogy(id, piece)).records;

test('creates numbered batches, keeps one copy of a repeated event, and a confirmed track-in leaves nothing pending', async t => {
  const api = await setup(t);
  assert.deepEqual((await api.get('/status')).body, { ok: true, adapter: 'mock', lastSyncAt: null, pending: 0,
    hermes: { enabled: false, configured: false, source: null, problem: 'disabled', state: 'disabled' } });
  const first = await api.post('/runs', input('SO-002'));
  assert.equal(first.status, 201);
  assert.equal(first.body.run.id, 'prod-20261219-001');
  assert.equal(first.body.run.date, '20261219');
  assert.deepEqual(first.body.run.settings, DEFAULT_SETTINGS);
  assert.equal((await api.post('/runs', input('SO-001'))).body.run.id, 'prod-20261219-002');
  const id = first.body.run.id;

  const published = await api.mesCall(id, 'publish_schedule');
  assert.equal(published.body.event.type, 'schedule.published');
  assert.equal((await api.mesCall(id, 'publish_schedule')).body.replayed, true, '同一版重送拿回原結果');

  const { run, state } = await api.batch(id);
  const start = makeEvent(run, state.seq + 1, 'production.started', { sim_tick: 0 });
  assert.equal((await api.post(`/runs/${id}/events`, start)).body.event.seq, 2);
  const again = await api.post(`/runs/${id}/events`, start);
  assert.equal(again.status, 200);
  assert.equal(again.body.replayed, true);

  const op = firstOp('SO-002');
  await driveUntil(api, id, a => a.kind === 'track_in');
  const enter = await api.mesCall(id, 'track_in', { operation_id: op.id });
  assert.equal(enter.status, 200);
  assert.equal(enter.body.applied, true);
  assert.equal(enter.body.event.type, 'mes.track_in');
  assert.equal(enter.body.event.transaction_id, enter.body.result.transaction_id);

  const batch = await api.batch(id);
  assert.deepEqual(batch.events.map(e => e.seq), [1, 2, 3, 4]);
  assert.deepEqual(batch.events.map(e => e.type), ['schedule.published', 'production.started', 'recognition.completed', 'mes.track_in']);
  assert.ok(batch.transactions.every(x => x.state === 'confirmed'));
  assert.deepEqual(batch.state.pending, []);
  assert.equal(batch.state.published, 1);
  const status = (await api.get('/status')).body;
  assert.equal(status.pending, 0);
  assert.equal(status.lastSyncAt, new Date(START).toISOString());
  assert.equal((await api.get('/runs')).body.runs.length, 2);
});

test('a timed-out track-in returns 504 and stays pending; the retry with the same id records once', async t => {
  const api = await setup(t), op = firstOp('SO-002');
  const id = await started(api, 'SO-002', timeoutAt(op));
  await driveUntil(api, id, a => a.kind === 'track_in');
  const lost = await api.mesCall(id, 'track_in', { operation_id: op.id });
  assert.equal(lost.status, 504);
  assert.equal(lost.body.code, 'timeout');
  assert.deepEqual({ ...lost.body.transaction, created_at: 0, updated_at: 0 }, { event_id: `${id}:${op.id}:track_in`, method: 'track_in',
    state: 'pending', attempts: 1, retries_left: 3, exhausted: false, next_retry_at: new Date(START + 500).toISOString(),
    last_error: 'timeout', result: null, event_seq: null, created_at: 0, updated_at: 0 });
  assert.equal((await genealogy(api, id, op.piece)).length, 1, 'MES 其實已經記了');
  assert.equal((await api.get('/status')).body.pending, 1);

  assert.equal((await api.mesCall(id, 'track_in', { operation_id: op.id })).body.code, 'retry_later');
  api.clock.now += 500;
  const retried = await api.mesCall(id, 'track_in', { operation_id: op.id });
  assert.equal(retried.status, 200);
  assert.equal(retried.body.result.replayed, true, 'MES 用原 ID 核對，回原交易');
  assert.equal(retried.body.applied, true);
  assert.equal((await genealogy(api, id, op.piece)).length, 1);
  const batch = await api.batch(id);
  assert.equal(batch.events.filter(e => e.type === 'mes.track_in').length, 1);
  assert.equal(batch.state.operations[op.id].trackIn, true);
  assert.deepEqual(batch.state.pending, []);
});

test('a late answer for an earlier batch settles only that batch', async t => {
  const api = await setup(t), op = firstOp('SO-002');
  const old = await started(api, 'SO-002', timeoutAt(op));
  await driveUntil(api, old, a => a.kind === 'track_in');
  assert.equal((await api.mesCall(old, 'track_in', { operation_id: op.id })).status, 504);
  assert.equal((await api.event(old, 'production.terminated')).status, 200, '有未確認交易也能終止');

  const id = await started(api, 'SO-002');
  await driveUntil(api, id, a => a.kind === 'track_out');
  const before = await api.batch(id);

  api.clock.now += 500;
  const late = await api.mesCall(old, 'track_in', { operation_id: op.id });
  assert.equal(late.status, 200);
  assert.equal(late.body.applied, false);
  assert.equal(late.body.reason, 'final', '前批已終止，只結清交易');
  const previous = await api.batch(old);
  assert.equal(previous.state.status, 'terminated');
  assert.equal(previous.state.counts.trackIn, 0);
  assert.deepEqual(previous.state.pending, []);
  assert.equal(previous.transactions.find(x => x.method === 'track_in').state, 'confirmed');
  assert.deepEqual(await api.batch(id), before, '當前批次一點都沒變');
});

test('batches, events and pending transactions survive a restart of the middleware', async t => {
  const api = await setup(t), op = firstOp('SO-002');
  const id = await started(api, 'SO-002', timeoutAt(op));
  await driveUntil(api, id, a => a.kind === 'track_in');
  assert.equal((await api.mesCall(id, 'track_in', { operation_id: op.id })).status, 504);
  const before = await api.batch(id);
  await api.restart();
  assert.deepEqual(await api.batch(id), before);
  assert.equal(before.state.pending.length, 1);
  assert.equal((await api.get('/status')).body.pending, 1);
  assert.equal((await api.post('/runs', input('SO-001'))).body.run.id, 'prod-20261219-002', '流水號接著編');
});

// CR-05：MES 已提交後斷線、中介重啟、兩個分頁同時重試
test('MES committed, the answer was lost, the middleware restarted and two tabs retry: one record, one event, nothing pending', async t => {
  const api = await setup(t), op = firstOp('SO-002');
  const id = await started(api, 'SO-002', timeoutAt(op));
  await driveUntil(api, id, a => a.kind === 'track_in');
  assert.equal((await api.mesCall(id, 'track_in', { operation_id: op.id })).status, 504);
  await api.restart();
  // 重啟後 MES 回應變慢：兩個分頁的重送會重疊
  api.mes.inject(id, [{ kind: 'late', at: { piece: op.piece, step: op.step }, call: 'track_in', times: 5, delay_ms: 30 }]);
  api.clock.now += 500;
  const both = await Promise.all([1, 2].map(() => api.mesCall(id, 'track_in', { operation_id: op.id })));
  const codes = both.map(r => r.body.code ?? 'ok').sort();
  assert.deepEqual(codes, ['in_flight', 'ok'], '同一個 event_id 同時只有一個執行者');
  const third = await api.mesCall(id, 'track_in', { operation_id: op.id });
  assert.equal(third.status, 200);
  assert.equal(third.body.replayed, true, '結清後再來拿原結果，不再打 MES');
  assert.equal((await genealogy(api, id, op.piece)).length, 1);
  const batch = await api.batch(id);
  assert.equal(batch.events.filter(e => e.type === 'mes.track_in').length, 1);
  assert.deepEqual(batch.state.pending, []);
  assert.equal(batch.transactions.find(x => x.method === 'track_in').attempts, 2);
});

test('an executor that never answers loses its lease; whoever answers last cannot undo the confirmation', async t => {
  const api = await setup(t), op = firstOp('SO-002');
  const id = await started(api, 'SO-002');
  await driveUntil(api, id, a => a.kind === 'track_in');
  api.mes.inject(id, [{ kind: 'mes_timeout', at: { piece: op.piece, step: op.step }, call: 'track_in', times: 1 }]);
  const stuck = api.mesCall(id, 'track_in', { operation_id: op.id }); // 這一個會逾時
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal((await api.mesCall(id, 'track_in', { operation_id: op.id })).body.code, 'in_flight');
  api.clock.now += TIMEOUT + 40 + 1; // lease 過期：當成執行者當掉
  const taken = await api.mesCall(id, 'track_in', { operation_id: op.id });
  assert.equal(taken.status, 200);
  assert.equal((await stuck).status, 504, '舊執行者照樣收到逾時');
  const batch = await api.batch(id);
  assert.equal(batch.transactions.find(x => x.method === 'track_in').state, 'confirmed', '晚到的逾時沒有把交易改回待確認');
  assert.equal(batch.events.filter(e => e.type === 'mes.track_in').length, 1);
  assert.equal((await genealogy(api, id, op.piece)).length, 1);
});

test('automatic retries stop at the configured count, survive a restart, and a manual retry still goes through one lock', async t => {
  assert.deepEqual(DEFAULT_SETTINGS.mes, { timeoutMs: 3000, retries: 3, backoffMs: [500, 1000, 2000] });
  const api = await setup(t), op = firstOp('SO-002');
  const id = await started(api, 'SO-002', timeoutAt(op, 'track_in', 99));
  await driveUntil(api, id, a => a.kind === 'track_in');
  const enter = () => api.mesCall(id, 'track_in', { operation_id: op.id });
  const waits = [];
  for (let attempt = 1; attempt <= 4; attempt++) {
    const { status, body } = await enter();
    assert.equal(status, 504);
    assert.equal(body.transaction.attempts, attempt);
    waits.push(body.transaction.next_retry_at && Date.parse(body.transaction.next_retry_at) - api.clock.now);
    if (attempt === 2) await api.restart(); // 重整、重啟都不歸零
    api.clock.now += 2000;
  }
  assert.deepEqual(waits, [500, 1000, 2000, null], '額外 3 次，間隔 0.5、1、2 秒，用完就沒有下一次');
  const exhausted = await enter();
  assert.equal(exhausted.body.code, 'retries_exhausted');
  assert.equal(exhausted.body.transaction.exhausted, true);
  assert.equal((await api.batch(id)).state.pending.length, 1, '未確認交易保留');

  // 自動重試耗盡：驅動端停線；有未確認交易不能恢復
  assert.equal((await api.event(id, 'interlock.raised', { operation_id: op.id, reason: 'mes_unconfirmed' })).status, 200);
  assert.equal((await api.event(id, 'production.resumed')).body.code, 'mes_pending');

  assert.equal((await api.mesCall(id, 'track_in', { operation_id: op.id, manual: true })).status, 504, '手動重試照樣經過執行權');
  api.mes.inject(id, []); // MES 恢復
  const manual = await api.mesCall(id, 'track_in', { operation_id: op.id, manual: true });
  assert.equal(manual.status, 200);
  assert.equal(manual.body.applied, false, '停線中確認的進站先不入帳');
  assert.equal(manual.body.reason, 'not_running');
  const stopped = await api.batch(id);
  assert.equal(stopped.state.status, 'stopped', '手動重試成功也不自動恢復');
  assert.deepEqual(stopped.state.pending, []);

  assert.equal((await api.event(id, 'production.resumed')).status, 200);
  const settled = await enter(); // 恢復後同一個 event_id 再來：不打 MES，入帳
  assert.equal(settled.body.applied, true);
  assert.equal((await genealogy(api, id, op.piece)).length, 1);
  assert.equal((await api.batch(id)).state.operations[op.id].trackIn, true);
});

// CR-02：批次帳寫入前用 check 驗證
test('an illegal event is refused with 409 and its reason, nothing is written, and seq stays contiguous', async t => {
  const api = await setup(t), op = firstOp('SO-002');
  const { body } = await api.post('/runs', input('SO-002'));
  const id = body.run.id;
  assert.equal((await api.event(id, 'production.completed')).body.code, 'not_running');
  const early = await api.mesCall(id, 'track_in', { operation_id: op.id });
  assert.deepEqual([early.status, early.body.code], [409, 'not_running'], '還沒開始不打 MES');
  await api.mesCall(id, 'publish_schedule');
  await api.event(id, 'production.started', { sim_tick: 0 });
  const unread = await api.mesCall(id, 'track_in', { operation_id: op.id });
  assert.deepEqual([unread.status, unread.body.code], [409, 'not_matched'], '沒有辨識一致就不送進站');
  assert.equal((await genealogy(api, id, op.piece)).length, 0);
  assert.equal((await api.mesCall(id, 'track_in', { operation_id: 'P09-NOPE-01' })).body.code, 'unknown_operation');

  const { run, state } = await api.batch(id);
  const refused = [
    [makeEvent(run, state.seq + 1, 'mes.track_in', { sim_tick: op.start, operation_id: op.id, station: op.station }), 'not_local'],
    [makeEvent(run, state.seq + 1, 'recognition.completed', { sim_tick: op.start + 1, operation_id: op.id, attempt: 1, station: op.station, result: 'match' }), 'not_at_gate'],
    [makeEvent(run, state.seq + 1, 'recognition.completed', { sim_tick: op.start, operation_id: op.id, attempt: 2, station: op.station, result: 'match' }), 'wrong_attempt'],
    [{ ...makeEvent(run, state.seq + 1, 'interlock.raised', { sim_tick: 0 }), schedule_revision: 2 }, 'other_revision'],
    [makeEvent(run, state.seq + 1, 'production.started', { sim_tick: 0 }), 'not_ready'],
    [{ ...makeEvent(run, state.seq + 1, 'production.terminated', { sim_tick: 0 }), event_id: 'prod-other:x' }, 'bad_request'],
  ];
  for (const [event, code] of refused) {
    const reply = await api.post(`/runs/${id}/events`, event);
    assert.equal(reply.body.code, code, event.type);
    assert.equal(reply.status, code === 'bad_request' ? 400 : 409);
  }
  assert.equal((await api.post('/runs/prod-none/events', makeEvent(run, 1, 'production.started', { sim_tick: 0 }))).status, 400);
  assert.equal((await api.get('/runs/prod-none')).status, 404);
  await driveUntil(api, id, a => a.kind === 'track_out');
  const batch = await api.batch(id);
  assert.deepEqual(batch.events.map(e => e.seq), batch.events.map((_, i) => i + 1));
  assert.equal(batch.state.fault, null);
});

test('while a transaction is unconfirmed, a new revision, resuming and completing are all refused', async t => {
  const api = await setup(t), op = firstOp('SO-002');
  const id = await started(api, 'SO-002', timeoutAt(op));
  await driveUntil(api, id, a => a.kind === 'track_in');
  assert.equal((await api.mesCall(id, 'track_in', { operation_id: op.id })).status, 504);
  assert.equal((await api.event(id, 'interlock.raised', { operation_id: op.id, reason: 'mes_unconfirmed' })).status, 200);
  const { run, state } = await api.batch(id);
  const plan = { revision: 2, operations: run.revisions[0].operations, durationTicks: run.revisions[0].durationTicks, isolate: [] };
  const revised = () => api.post(`/runs/${id}/events`, { ...makeEvent(run, state.seq + 1, 'schedule.revised', { sim_tick: state.tick }), plan });
  assert.equal((await revised()).body.code, 'mes_pending');
  assert.equal((await api.event(id, 'production.resumed')).body.code, 'mes_pending');
  assert.equal((await api.batch(id)).run.revisions.length, 1, '被拒的改版沒有寫進快照');

  api.clock.now += 500;
  const confirmed = await api.mesCall(id, 'track_in', { operation_id: op.id });
  assert.deepEqual([confirmed.status, confirmed.body.applied, confirmed.body.reason], [200, false, 'not_running'], '停線中確認的先不入帳');
  // MES 已記、帳上還沒入的進站：新版不能改它的站點或時刻
  const moved = plan.operations.map(o => o.id === op.id ? { ...o, start: o.start + 1 } : o);
  const bad = await api.post(`/runs/${id}/events`, { ...makeEvent(run, state.seq + 1, 'schedule.revised', { sim_tick: state.tick }),
    plan: { ...plan, operations: moved } });
  assert.deepEqual([bad.body.code, bad.body.operation_id], ['history_changed', op.id]);
  const next = await revised();
  assert.equal(next.status, 200);
  assert.equal(next.body.event.revision, 2);
  const batch = await api.batch(id);
  assert.deepEqual(batch.run.revisions.map(r => [r.revision, r.effectiveSeq, r.effectiveTick]), [[1, 1, 0], [2, next.body.event.seq, state.tick]]);
  assert.equal(batch.state.revision, 2);
  const v2 = await api.mesCall(id, 'publish_schedule');
  assert.equal(v2.body.event.event_id, `${id}:schedule:2`);
  assert.equal((await api.batch(id)).state.published, 2);
  assert.equal((await api.event(id, 'production.resumed')).status, 200);
  const entered = await api.mesCall(id, 'track_in', { operation_id: op.id });
  assert.equal(entered.body.applied, true, '恢復後補入帳，以新版記');
  assert.equal(entered.body.event.schedule_revision, 2);
  assert.equal(entered.body.result.transaction_id, confirmed.body.result.transaction_id);

  // 完成：全部出站後若還有未確認的異常回報，不能記完成
  const last = await driveUntil(api, id, a => a.kind === 'complete');
  const lastOp = run.revisions[0].operations.reduce((a, b) => b.end > a.end ? b : a);
  api.mes.inject(id, [{ kind: 'mes_timeout', at: { piece: lastOp.piece, step: lastOp.step }, call: 'report_exception', times: 1 }]);
  const report = { event_id: `${id}:${lastOp.id}:exception:1`, operation_id: lastOp.id, result: 'note', reason: '測試' };
  assert.equal((await api.mesCall(id, 'report_exception', report)).status, 504);
  assert.equal((await api.event(id, 'production.completed', { sim_tick: last.tick })).body.code, 'mes_pending');
  assert.equal((await api.mesCall(id, 'report_exception', { ...report, reason: '別的' })).body.code, 'conflict');
  api.clock.now += 500;
  assert.equal((await api.mesCall(id, 'report_exception', report)).body.applied, false, '異常回報不推進進度');
  assert.equal((await api.event(id, 'production.completed', { sim_tick: last.tick })).status, 200);
  assert.equal((await api.batch(id)).state.status, 'completed');
});

test('a whole SO-001 batch runs through the middleware with one MES record per gate', async t => {
  const api = await setup(t);
  const id = await started(api, 'SO-001');
  const timings = { track_in: [], track_out: [], event: [] };
  for (let guard = 0; guard < 1000; guard++) {
    const t0 = performance.now(), { action, reply } = await step(api, id);
    if (!action) break;
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    (timings[action.kind] ?? timings.event).push(performance.now() - t0);
  }
  const batch = await api.batch(id);
  assert.equal(batch.state.status, 'completed');
  assert.deepEqual(batch.state.counts, { recognition: { match: 42, mismatch: 0, unreadable: 0, low_confidence: 0 }, trackIn: 42, trackOut: 42 });
  assert.equal(batch.state.done.length, 6);
  assert.equal(batch.events.length, 1 + 1 + 42 * 3 + 1);
  assert.equal(batch.transactions.length, 1 + 84);
  for (const piece of batch.state.done) assert.equal((await genealogy(api, id, piece)).length, 14);
  // 計時含一次 GET 摺疊與一次 POST（P3-3 的驅動端也是這樣一步一往返）
  const median = list => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];
  const report = Object.fromEntries(Object.entries(timings).map(([k, v]) => [k, { n: v.length, median: +median(v).toFixed(2), max: +Math.max(...v).toFixed(2) }]));
  t.diagnostic(JSON.stringify(report));
  assert.ok(report.track_in.median < 20, `代打進站中位數 ${report.track_in.median} ms`);
});

test('the dev middleware leaves other paths to Vite and answers unknown routes with 404', async t => {
  const api = await setup(t);
  assert.equal((await api.get('/nope')).status, 404);
  assert.equal((await api.post('/runs', null)).status, 400);
  assert.equal((await api.mesCall('prod-none', 'drop_tables')).status, 400);
});
