// MES Adapter 契約（P3-1，主企劃 8.1、8.2；CR-05）：同一組案例在 MockMes 與 HttpMes（對本機假 MES）各跑一次。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMes } from '../services/mes/adapter.js';
import { HttpMes } from '../services/mes/http-mes.js';
import { MockMes } from '../services/mes/mock-mes.js';
import { startFakeMes } from './fake-mes-server.js';

const EXAMPLE = JSON.parse(readFileSync(new URL('../mes.config.example.json', import.meta.url), 'utf8'));
const TOKEN = 'mes-test-token';
const TIMEOUT = 80;
const RUN = 'prod-20261219-001';

// backend 是規則所在的 MockMes：注入情境、查實績都對它
const ADAPTERS = {
  MockMes: async t => {
    const mes = new MockMes({ timeoutMs: TIMEOUT });
    t.after(() => mes.close());
    return { mes, backend: mes };
  },
  HttpMes: async t => {
    const fake = await startFakeMes(t, { token: TOKEN, fields: EXAMPLE.fields });
    return { mes: new HttpMes({ baseUrl: fake.url, token: TOKEN, fields: EXAMPLE.fields, timeoutMs: TIMEOUT }), ...fake };
  },
};

// 兩件、各兩道的小派工
const OPS = [
  { id: 'P01-ROUGH-01', piece: 'P01', step: 'ROUGH', index: 1, station: 'ROUGH-01', start: 10, end: 40 },
  { id: 'P01-GRIND-02', piece: 'P01', step: 'GRIND', index: 2, station: 'GRIND-01', start: 50, end: 80 },
  { id: 'P02-ROUGH-01', piece: 'P02', step: 'ROUGH', index: 1, station: 'ROUGH-01', start: 40, end: 70 },
  { id: 'P02-GRIND-02', piece: 'P02', step: 'GRIND', index: 2, station: 'GRIND-01', start: 80, end: 110 },
];
const schedule = (revision, operations = OPS) => ({ event_id: `${RUN}:schedule:${revision}`, production_run_id: RUN,
  order_id: 'SO-002', schedule_revision: revision, operations, occurred_at: new Date().toISOString() });
const report = (kind, op, { revision = 1, ...extra } = {}) => ({ event_id: `${RUN}:${op.id}:${kind}`, production_run_id: RUN,
  order_id: 'SO-002', schedule_revision: revision, operation_id: op.id, piece: op.piece, station: op.station,
  sim_tick: kind === 'track_out' ? op.end : op.start, occurred_at: new Date().toISOString(),
  ...(kind === 'track_in' && { recognition: { result: 'match' } }), ...extra });
const trackIn = (op, extra) => report('track_in', op, extra);
const trackOut = (op, extra) => report('track_out', op, extra);
const records = async (mes, piece = 'P01') => (await mes.get_genealogy(RUN, piece)).records;

async function published(t, name) {
  const adapter = await ADAPTERS[name](t);
  assert.equal((await adapter.mes.publish_schedule(schedule(1))).ok, true);
  return adapter;
}

for (const name of Object.keys(ADAPTERS)) {
  test(`${name}: reads a work order generated from ORDERS`, async t => {
    const { mes } = await ADAPTERS[name](t);
    assert.deepEqual(await mes.get_work_order('SO-001'), { ok: true, order_id: 'SO-001',
      recipe: { id: 'PHONE-MOLD-6', version: '1.74-cmm-synthetic', code: 'PM6' }, quantity: 6, due_minutes: 240 });
    assert.deepEqual(await mes.get_work_order('SO-999'), { ok: false, code: 'not_found' });
  });

  test(`${name}: publishes a schedule, serves dispatch and rejects older revisions`, async t => {
    const { mes } = await published(t, name);
    const dispatch = await mes.get_dispatch(RUN, 1, 'P01-GRIND-02');
    assert.equal(dispatch.ok, true);
    assert.deepEqual(dispatch.operation, OPS[1]);
    assert.equal(dispatch.recipe_code, 'SP3');
    assert.equal((await mes.publish_schedule(schedule(1))).replayed, true, '同一筆發布重送回原結果');
    assert.equal((await mes.publish_schedule({ ...schedule(1), event_id: 'other' })).code, 'stale_revision');
    assert.equal((await mes.publish_schedule(schedule(2))).ok, true);
    assert.equal((await mes.publish_schedule({ ...schedule(1), event_id: 'again' })).code, 'stale_revision');
    assert.equal((await mes.get_dispatch(RUN, 1, 'P01-GRIND-02')).code, 'stale_revision');
    assert.equal((await mes.get_dispatch(RUN, 3, 'P01-GRIND-02')).code, 'unknown_revision');
    assert.equal((await mes.get_dispatch('prod-other', 1, 'P01-GRIND-02')).code, 'unknown_run');
    assert.equal((await mes.publish_schedule({ ...schedule(1), event_id: 'x', production_run_id: 'r2', order_id: 'SO-9' })).code,
      'not_found');
  });

  test(`${name}: tracks in and out and keeps the genealogy in order`, async t => {
    const { mes } = await published(t, name);
    const first = await mes.track_in(trackIn(OPS[0]));
    assert.match(first.transaction_id, /^MES-\d{6}$/);
    assert.deepEqual(first, { ok: true, event_id: `${RUN}:P01-ROUGH-01:track_in`, transaction_id: first.transaction_id });
    assert.equal((await mes.track_out(trackOut(OPS[0]))).ok, true);
    assert.equal((await mes.report_exception(report('exception', OPS[1], { result: 'low_confidence' }))).ok, true);
    assert.equal((await mes.track_in(trackIn(OPS[1]))).ok, true);
    const history = await records(mes);
    assert.deepEqual(history.map(r => [r.kind, r.operation_id, r.station, r.sim_tick]), [
      ['track_in', 'P01-ROUGH-01', 'ROUGH-01', 10], ['track_out', 'P01-ROUGH-01', 'ROUGH-01', 40],
      ['exception', 'P01-GRIND-02', 'GRIND-01', 50], ['track_in', 'P01-GRIND-02', 'GRIND-01', 50]]);
    assert.deepEqual(history[0].recognition, { result: 'match' });
    assert.equal(history[2].result, 'low_confidence');
    assert.deepEqual(await records(mes, 'P02'), []);
  });

  test(`${name}: the same event_id sent twice is recorded once`, async t => {
    const { mes } = await published(t, name);
    const first = await mes.track_in(trackIn(OPS[0]));
    const again = await mes.track_in(trackIn(OPS[0]));
    assert.deepEqual(again, { ...first, replayed: true });
    assert.equal((await records(mes)).length, 1);
  });

  test(`${name}: concurrent sends of one event_id leave one record (CR-05)`, async t => {
    const { mes } = await published(t, name);
    const results = await Promise.all(Array.from({ length: 5 }, () => mes.track_in(trackIn(OPS[0]))));
    assert.ok(results.every(r => r.ok && r.transaction_id === results[0].transaction_id));
    assert.equal(results.filter(r => !r.replayed).length, 1);
    assert.equal((await records(mes)).length, 1);
  });

  test(`${name}: same event_id with other business fields is a conflict, occurred_at alone is not (CR-05)`, async t => {
    const { mes } = await published(t, name);
    const first = await mes.track_in(trackIn(OPS[0], { occurred_at: '2026-12-19T01:00:00.000Z' }));
    assert.deepEqual(await mes.track_in(trackIn(OPS[0], { occurred_at: '2026-12-19T01:00:05.000Z' })), { ...first, replayed: true });
    assert.deepEqual(await mes.track_in(trackIn(OPS[0], { sim_tick: 11 })), { ok: false, code: 'conflict' });
    assert.deepEqual(await mes.track_in(trackIn(OPS[0], { recognition: { result: 'mismatch' } })), { ok: false, code: 'conflict' });
    assert.deepEqual(await mes.track_out({ ...trackOut(OPS[0]), event_id: first.event_id }), { ok: false, code: 'conflict' },
      '同一個 ID 拿去報別的方法也是衝突');
    assert.equal((await records(mes)).length, 1);
  });

  test(`${name}: an old revision's executed transaction stays checkable, an unexecuted one is stale (CR-05)`, async t => {
    const { mes } = await published(t, name);
    const done = await mes.track_in(trackIn(OPS[0]));
    // 第 2 版拿掉 P02（隔離），P01 照舊
    assert.equal((await mes.publish_schedule(schedule(2, OPS.slice(0, 2)))).ok, true);
    assert.deepEqual(await mes.track_in(trackIn(OPS[0])), { ...done, replayed: true }, '原 event_id 查得到原結果');
    assert.deepEqual(await mes.track_out(trackOut(OPS[0])), { ok: false, code: 'stale_revision' });
    assert.deepEqual(await mes.track_in(trackIn(OPS[2])), { ok: false, code: 'stale_revision' });
    assert.equal((await mes.track_out(trackOut(OPS[0], { revision: 2 }))).ok, true, '新版照常報工');
    assert.deepEqual(await mes.track_in(trackIn(OPS[2], { revision: 2 })), { ok: false, code: 'unknown_operation' });
    assert.deepEqual(await mes.track_in(trackIn(OPS[1], { revision: 3 })), { ok: false, code: 'unknown_revision' });
  });

  test(`${name}: enforces operation order and the dispatched station`, async t => {
    const { mes } = await published(t, name);
    assert.deepEqual(await mes.track_out(trackOut(OPS[0])), { ok: false, code: 'not_tracked_in' });
    assert.deepEqual(await mes.track_in(trackIn(OPS[1])), { ok: false, code: 'previous_open' });
    assert.deepEqual(await mes.track_in(trackIn(OPS[0], { station: 'ROUGH-02' })), { ok: false, code: 'wrong_station' });
    assert.deepEqual(await mes.track_in(trackIn(OPS[0], { piece: 'P02' })), { ok: false, code: 'wrong_piece' });
    assert.equal((await mes.track_in(trackIn(OPS[0]))).ok, true, '被拒絕的 ID 不記帳，條件對了可以再送');
    assert.deepEqual(await mes.track_in({ ...trackIn(OPS[0]), event_id: 'second-id' }), { ok: false, code: 'already_tracked_in' });
    assert.equal((await mes.track_out(trackOut(OPS[0]))).ok, true);
    assert.deepEqual(await mes.track_out({ ...trackOut(OPS[0]), event_id: 'second-out' }), { ok: false, code: 'already_tracked_out' });
    assert.deepEqual(await mes.track_in({ ...trackIn(OPS[0]), event_id: 'other-run', production_run_id: 'prod-other' }), { ok: false, code: 'unknown_run' });
    assert.equal((await mes.get_genealogy('prod-other', 'P01')).code, 'unknown_run');
  });

  test(`${name}: mes_timeout commits, times out, and the retry returns the original result`, async t => {
    const { mes, backend } = await published(t, name);
    backend.inject(RUN, [{ kind: 'mes_timeout', at: { piece: 'P01', step: 'ROUGH' }, call: 'track_in', delay_ms: TIMEOUT * 3 }]);
    await assert.rejects(mes.track_in(trackIn(OPS[0])), { name: 'MesError', code: 'timeout' });
    const retry = await mes.track_in(trackIn(OPS[0]));
    assert.equal(retry.replayed, true, 'MES 第一次就寫入了，重送只拿回原結果');
    assert.equal((await records(mes)).length, 1);
  });

  test(`${name}: mes_timeout beyond the retry budget keeps failing`, async t => {
    const { mes, backend } = await published(t, name);
    backend.inject(RUN, [{ kind: 'mes_timeout', at: { piece: 'P01', step: 'ROUGH' }, call: 'track_in', times: 4,
      delay_ms: TIMEOUT * 3 }]);
    for (let attempt = 0; attempt < 4; attempt++)
      await assert.rejects(mes.track_in(trackIn(OPS[0])), { code: 'timeout' }, `第 ${attempt + 1} 次`);
    assert.equal((await records(mes)).length, 1, '一直逾時也只有一筆實績');
    assert.equal((await mes.track_in(trackIn(OPS[0]))).replayed, true, '注入用完後核對得到');
  });

  test(`${name}: late answers within the timeout still succeed`, async t => {
    const { mes, backend } = await published(t, name);
    backend.inject(RUN, [{ kind: 'late', at: { piece: 'P01', step: 'ROUGH' }, call: 'track_in', delay_ms: TIMEOUT / 4 }]);
    const started = performance.now();
    assert.equal((await mes.track_in(trackIn(OPS[0]))).ok, true);
    assert.ok(performance.now() - started >= TIMEOUT / 4 - 2);
  });

  test(`${name}: a write missing business fields is a caller error`, async t => {
    const { mes } = await published(t, name);
    const { station, recognition, ...partial } = trackIn(OPS[0]);
    await assert.rejects(mes.track_in(partial), { name: 'TypeError', message: 'track_in 缺少欄位：station、recognition' });
  });
}

test('HttpMes speaks the MES field names from mes.config.example.json', async t => {
  const { mes, requests } = await ADAPTERS.HttpMes(t);
  await mes.publish_schedule(schedule(1));
  await mes.track_in(trackIn(OPS[0]));
  const body = requests.at(-1).body;
  assert.equal(requests.at(-1).url, '/track-in');
  assert.equal(body.transactionId, `${RUN}:P01-ROUGH-01:track_in`);
  assert.equal(body.lotId, RUN);
  assert.equal(body.equipmentId, 'ROUGH-01');
  for (const ours of ['event_id', 'production_run_id', 'station', 'operation_id']) assert.equal(ours in body, false, ours);
  assert.deepEqual(requests[0].body.operations[0].materialSerial, 'P01', '巢狀的工序也換欄位名');
});

test('HttpMes: a rejected token or a dead server is an error, not a rejection', async t => {
  const fake = await startFakeMes(t, { token: TOKEN, fields: EXAMPLE.fields });
  const wrong = new HttpMes({ baseUrl: fake.url, token: 'wrong', fields: EXAMPLE.fields, timeoutMs: TIMEOUT });
  await assert.rejects(wrong.get_work_order('SO-001'), { name: 'MesError', code: 'unauthorized' });
  const dead = new HttpMes({ baseUrl: 'http://127.0.0.1:1', token: TOKEN, timeoutMs: TIMEOUT });
  await assert.rejects(dead.get_work_order('SO-001'), { name: 'MesError', code: 'unavailable' });
});

test('createMes picks the adapter from MES_ADAPTER and never falls back to mock', t => {
  const root = mkdtempSync(join(tmpdir(), 'mes-config-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const mock = createMes({}, { root });
  t.after(() => mock.close());
  assert.ok(mock instanceof MockMes);
  assert.throws(() => createMes({ MES_ADAPTER: 'http' }, { root }), { message: /沒有 mes\.config\.json/ });
  writeFileSync(join(root, 'mes.config.json'), JSON.stringify({ auth: { type: 'bearer' } }));
  assert.throws(() => createMes({ MES_ADAPTER: 'http' }, { root }), { message: 'MES_ADAPTER=http 缺少設定：baseUrl、auth.tokenEnv' });
  writeFileSync(join(root, 'mes.config.json'), JSON.stringify(EXAMPLE));
  assert.throws(() => createMes({ MES_ADAPTER: 'http' }, { root }), { message: 'MES_ADAPTER=http 缺少設定：環境變數 MES_TOKEN' });
  assert.ok(createMes({ MES_ADAPTER: 'http', MES_TOKEN: 'x' }, { root }) instanceof HttpMes);
  assert.throws(() => createMes({ MES_ADAPTER: 'soap' }, { root }), { message: /只能是 mock 或 http/ });
});

test('MockMes on one database file: two connections still record one event', async t => {
  const root = mkdtempSync(join(tmpdir(), 'mes-file-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'mes.sqlite');
  const a = new MockMes({ path }), b = new MockMes({ path });
  t.after(() => { a.close(); b.close(); });
  await a.publish_schedule(schedule(1));
  const [x, y] = await Promise.all([a.track_in(trackIn(OPS[0])), b.track_in(trackIn(OPS[0]))]);
  assert.equal(x.transaction_id, y.transaction_id);
  assert.equal((await records(a)).length, 1);
  const reopened = new MockMes({ path });
  t.after(() => reopened.close());
  assert.equal((await reopened.track_in(trackIn(OPS[0]))).replayed, true, '重開同一個檔還核對得到');
});

test('MockMes tracks in within 5 ms on an in-memory database', async t => {
  const mes = new MockMes();
  t.after(() => mes.close());
  const ops = Array.from({ length: 200 }, (_, i) => ({ ...OPS[0], id: `P${i}-ROUGH-01`, piece: `P${i}` }));
  await mes.publish_schedule(schedule(1, ops));
  const times = [];
  for (const op of ops) {
    const started = performance.now();
    assert.equal((await mes.track_in(trackIn(op))).ok, true);
    times.push(performance.now() - started);
  }
  times.sort((a, b) => a - b);
  const median = times[100], worst = times.at(-1);
  t.diagnostic(`track_in median ${median.toFixed(3)} ms, max ${worst.toFixed(3)} ms`);
  assert.ok(median < 5, `median ${median} ms`);
});

// 最終回執（P7-3）：已受理、缺欄位、對不上的回覆都不能確認；用原 event_id 再送，拿到最終回執才生效一次
test('HttpMes: accepted, incomplete and mismatched receipts stay pending until a final one arrives for the same event', async t => {
  const { ProductionLedger } = await import('../services/production/store.js'), { input } = await import('./production-harness.js');
  const event = 'EVENT', replies = [
    [202, { event_id: event, transaction_id: 'T1' }], [200, { event_id: event }], [200, { event_id: event, transaction_id: '' }],
    [200, { transaction_id: 'T1' }], [200, { event_id: 'other', transaction_id: 'T1' }], [201, { event_id: event, transaction_id: 'T1' }]];
  const sent = [];
  const mes = new HttpMes({ baseUrl: 'https://mes.invalid', token: TOKEN, fetch: async (url, init) => {
    const { event_id } = JSON.parse(init.body), [status, body] = replies[sent.push(event_id) - 1];
    return Response.json({ ...body, ...(body.event_id === event && { event_id }) }, { status });
  } });
  const ledger = new ProductionLedger({ mes, adapter: 'http' });
  t.after(() => ledger.close());
  const { run } = ledger.createRun(input('SO-002'));
  for (let i = 1; i < replies.length; i++) {
    const reply = await ledger.callMes(run.id, 'publish_schedule', { manual: true });
    assert.deepEqual([reply.ok, reply.code], [false, 'not_final'], `第 ${i} 種`);
    const { state } = ledger.getRun(run.id);
    assert.deepEqual([state.published, state.pending.length, state.seq], [0, 1, 0]);
  }
  assert.equal((await ledger.callMes(run.id, 'publish_schedule', { manual: true })).applied, true);
  assert.equal((await ledger.callMes(run.id, 'publish_schedule', { manual: true })).replayed, true);
  assert.equal(new Set(sent).size, 1);
  assert.equal(sent.length, replies.length);
  assert.deepEqual([ledger.getRun(run.id).state.published, ledger.getRun(run.id).events.length], [1, 1]);
});
