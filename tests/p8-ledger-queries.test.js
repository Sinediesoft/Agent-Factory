// 批次帳的三種查詢（P8-4）：最新批次、歷史清單、單批。接回只讀最新一批；歷史清單由畫面另取（run-history.js）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MesError } from '../services/mes/contract.js';
import { MockMes } from '../services/mes/mock-mes.js';
import { ProductionLedger } from '../services/production/store.js';
import { ledgerClient } from '../src/production-client.js';
import { createProductionDriver } from '../src/production-driver.js';
import { createRunHistory } from '../src/run-history.js';
import { input, setup } from './production-harness.js';

const T0 = Date.parse('2026-12-23T01:00:00Z');
function ledgerAt(t, { path, mes = new MockMes() } = {}) {
  const clock = { now: T0 }, ledger = new ProductionLedger({ path, mes, now: () => clock.now });
  t.after(() => { ledger.close(); mes.close?.(); });
  return { clock, ledger };
}
// 驅動端對直連來源的每一次呼叫
function counted(ledger) {
  const calls = [];
  const api = Object.fromEntries(Object.entries(ledgerClient(ledger)).map(([name, fn]) => [name, (...args) => { calls.push([name, ...args]); return fn(...args); }]));
  return { api, calls };
}

test('an empty ledger has no latest batch and an empty history, and a page or service still starts on it', async t => {
  const { ledger } = ledgerAt(t);
  assert.deepEqual([ledger.latestRunId(), ledger.listRuns(), ledger.head()], [null, [], null]);
  const { api, calls } = counted(ledger), d = createProductionDriver({ api });
  await d.restore();
  assert.deepEqual([d.checked, d.batch, d.error, calls], [true, null, null, [['latest']]]);
  const env = await setup(t);
  assert.deepEqual(await env.api.latest(), { status: 200, ok: true, id: null });
});

test('newest first by creation time, then by batch id; the latest batch is the head of the history', t => {
  const { clock, ledger } = ledgerAt(t), ids = [];
  for (const at of [T0 + 10_000, T0, T0]) { clock.now = at; ids.push(ledger.createRun(input('SO-002')).run.id); }
  const [late, first, second] = ids; // 第 1 批建立時間最晚；後兩批同時建立，代號大的在前
  assert.deepEqual(ledger.listRuns().map(r => r.id), [late, second, first]);
  assert.equal(ledger.latestRunId(), late);
  assert.equal(ledger.head().id, late);
});

test('an unconfirmed MES transaction shows as pending in the history and the batch, and does not change which batch is latest', async t => {
  const mes = { publish_schedule: async () => { throw new MesError('timeout', '沒回應'); }, close() {} };
  const { clock, ledger } = ledgerAt(t, { mes });
  const a = ledger.createRun(input('SO-002')).run;
  clock.now += 1000;
  const b = ledger.createRun(input('SO-001')).run;
  assert.equal((await ledger.callMes(a.id, 'publish_schedule')).code, 'timeout');
  assert.deepEqual(ledger.listRuns().map(r => [r.id, r.pending]), [[b.id, 0], [a.id, 1]]);
  assert.equal(ledger.getRun(a.id).state.pending.length, 1);
  assert.equal(ledger.latestRunId(), b.id);
});

test('queries write nothing: no event, transaction or retry state changes, over HTTP or direct', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'p8-queries-')), path = join(dir, 'production.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = await setup(t, { path });
  const d = env.driver(), run = await d.create(input('SO-002'));
  await d.start();
  while (d.batch.state.counts.trackOut < 3) { env.fake.now += 100; d.advance(env.fake.now); await d.settled(); }
  env.ledger.createRun(input('SO-003')); // 沒有派工、沒有交易的一批
  const raw = new DatabaseSync(path);
  t.after(() => raw.close());
  const dump = () => ['runs', 'events', 'transactions', 'run_identity', 'approvals'].map(table => raw.prepare(`select * from ${table} order by 1, 2`).all());
  const before = dump(), version = env.ledger.head().version;
  for (let i = 0; i < 5; i++) {
    env.ledger.latestRunId(); env.ledger.listRuns(); env.ledger.getRun(run.id); env.ledger.head();
    await env.api.latest(); await env.api.list(); await env.api.get(run.id);
  }
  assert.deepEqual(dump(), before);
  assert.equal(env.ledger.head().version, version);
});

test('reconnecting reads only the latest batch, not the history, over HTTP and direct', async t => {
  // 最新一批建好還沒發布派工：接回後照原規則補發，所有呼叫都只碰這一批
  const only = (calls, newest) => calls[0][0] === 'latest' && calls.slice(1).every(([name, id]) => name !== 'list' && id === newest);
  const { clock, ledger } = ledgerAt(t);
  for (let i = 0; i < 5; i++) { clock.now += 1000; ledger.createRun(input('SO-002')); }
  const newest = ledger.latestRunId(), { api, calls } = counted(ledger), d = createProductionDriver({ api });
  await d.restore();
  assert.deepEqual([d.batch.run.id, d.batch.state.published], [newest, 1]);
  assert.ok(only(calls, newest), JSON.stringify(calls));

  const env = await setup(t), sent = [];
  for (let i = 0; i < 3; i++) await env.api.create(input('SO-002'));
  const http = Object.fromEntries(Object.entries(env.api.http).map(([name, fn]) => [name, (...args) => { sent.push([name, ...args]); return fn(...args); }]));
  const page = createProductionDriver({ api: http });
  await page.restore();
  assert.equal(page.batch.run.id, env.ledger.latestRunId());
  assert.ok(only(sent, page.batch.run.id), JSON.stringify(sent.map(c => c.slice(0, 2))));
});

test('the history list is read again only when the current batch or its status changes, and a late reply never wins', async () => {
  const pending = [];
  const api = { list: () => new Promise(resolve => pending.push(resolve)) };
  let changes = 0;
  const history = createRunHistory({ api, onChange: () => changes++ });
  const view = (id, status) => ({ run: { id }, state: { status } });
  history.follow(null);
  history.follow(null);
  history.follow(view('a', 'ready'));
  history.follow(view('a', 'ready'));
  history.follow(view('a', 'running'));
  history.follow(view('b', 'ready'));
  assert.equal(pending.length, 4, '沒有批次、a 就緒、a 生產中、b 就緒各讀一次');
  pending[3]({ ok: true, runs: [{ id: 'b' }, { id: 'a' }] });
  pending[2]({ ok: true, runs: [{ id: 'a' }] });
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual([history.runs.map(r => r.id), changes], [['b', 'a'], 1]);
  history.follow(view('b', 'running'));
  pending[4]({ ok: false, code: 'offline' });
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual([history.runs.map(r => r.id), changes], [['b', 'a'], 1], '讀不到時保留上一份');
});

test('an older ledger file without the per-batch transaction index gets it on open, and every per-batch transaction read searches it', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'p8-index-')), path = join(dir, 'production.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const indexes = db => db.prepare(`select name from sqlite_master where type = 'index' and tbl_name = 'transactions' and sql is not null`).all();
  const first = new ProductionLedger({ path, mes: new MockMes() });
  const { run } = first.createRun(input('SO-002'));
  await first.callMes(run.id, 'publish_schedule');
  first.close();
  const raw = new DatabaseSync(path);
  t.after(() => raw.close());
  for (const { name } of indexes(raw)) raw.exec(`drop index "${name}"`); // 加索引以前的檔：交易表只有主鍵
  assert.equal(indexes(raw).length, 0);

  const { ledger } = ledgerAt(t, { path }), sql = new Set(), prepare = DatabaseSync.prototype.prepare;
  assert.equal(indexes(raw).length, 1, '開帳時補建');
  DatabaseSync.prototype.prepare = function (text) { sql.add(text.replace(/\s+/g, ' ')); return prepare.call(this, text); };
  try {
    ledger.listRuns(); ledger.head();
    const last = ledger.getRun(run.id).run.revisions.at(-1);
    ledger.appendEvent(run.id, { type: 'schedule.revised', event_id: `${run.id}:revise`, sim_tick: 0,
      plan: { ...last, revision: 2, isolate: [] } }); // 改排時查 MES 已確認、帳上未入的報工
  } finally { DatabaseSync.prototype.prepare = prepare; }
  const perBatch = [...sql].filter(text => /from transactions where production_run_id = \?/.test(text));
  assert.ok(perBatch.length >= 4, `單批、未決、head、改排都依批次查交易：${perBatch.length}`);
  for (const text of perBatch) {
    const plan = raw.prepare(`explain query plan ${text}`).all().map(r => r.detail).join(' | ');
    assert.match(plan, /^SEARCH transactions USING INDEX/, `${text} → ${plan}`);
  }
  assert.deepEqual(ledger.getRun(run.id).transactions.map(x => x.state), ['confirmed'], '舊檔的交易照樣讀得到');
});
