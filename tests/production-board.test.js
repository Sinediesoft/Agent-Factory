// 甘特圖與看板（P3-4，主企劃 9.4、11.5.2）：經真的中介跑批次，再用批次帳的結果算甘特圖與看板。
import test from 'node:test';
import assert from 'node:assert/strict';
import { ORDERS } from '../src/config.js';
import { factoryConfig, restoreFactoryLayout } from '../src/factory-layout.js';
import { ganttCounts, ganttModel } from '../src/gantt.js';
import { latencySummary, orderSummary, pieceHistory, pieceStatus, recognitionStats, viewSignature } from '../src/production-board.js';
import { buildSimulation } from '../src/sim.js';
import { ended, frames, input, setup, simOf } from './production-harness.js';
import { southCell } from './rail-cells.js';

const configOf = orderId => factoryConfig(restoreFactoryLayout(null), ORDERS[orderId]);
const model = (orderId, view) => ganttModel(configOf(orderId), simOf(orderId), view);

test('after one SO-001 batch every operation has its plan, actual, recognition mark and both MES marks: 42 each', async t => {
  const env = await setup(t);
  const d = env.driver();
  await d.create(input('SO-001'));
  const before = ganttCounts(model('SO-001', d.batch));
  assert.deepEqual([before.planned, before.actual, before.mesIn, before.mesOut], [42, 0, 0, 0], '就緒時只有預排');
  assert.equal(before.recognition.pending, 0, '還沒開始不算到了關卡');
  await d.start();
  await frames(d, env.fake, { until: ended(d) });
  assert.equal(d.status(), 'completed');
  const m = model('SO-001', d.batch), counts = ganttCounts(m);
  assert.deepEqual([counts.planned, counts.actual, counts.done, counts.recognition.match, counts.mesIn, counts.mesOut],
    [42, 42, 42, 42, 42, 42]);
  assert.equal(counts.travel, simOf('SO-001').tasks.length, '每趟搬運一條');
  assert.match(m.heading, new RegExp(`${d.batch.run.id} · SO-001 · 第 1 版`));
  assert.deepEqual(m.rows.filter(r => r.kind === 'station').map(r => r.id), Object.keys(configOf('SO-001').stations));

  const order = orderSummary(d.batch, ORDERS['SO-001'], simOf('SO-001').stats.completedAtMinutes);
  assert.deepEqual([order.done, order.isolated, order.open, order.total, order.dueMinutes], [6, 0, 0, 6, 240]);
  assert.deepEqual([order.estimateMinutes.toFixed(1), order.late], ['246.0', true], '出廠 46 模組布局比交期 240 分晚');
  assert.deepEqual(recognitionStats(d.batch), { reads: 42, match: 42, mismatch: 0, unreadable: 0, low_confidence: 0, retries: 0, operations: 42 });
  const p03 = pieceHistory(d.batch, 'P03');
  assert.deepEqual(p03.map(h => h.id), d.batch.run.revisions[0].operations.filter(op => op.piece === 'P03')
    .sort((a, b) => a.start - b.start).map(op => op.id));
  for (const h of p03) {
    assert.deepEqual([h.mesIn, h.mesOut, h.recognition, h.readings.length], ['confirmed', 'confirmed', 'match', 1]);
    assert.match(h.readings[0].datamatrix.text, /-P03-/);
    assert.ok(h.readings[0].ocr.confidence >= 0.7);
  }
});

test('while MES has not confirmed a track-in the bar shows the read as matched and the MES mark as pending (hollow)', async t => {
  const env = await setup(t);
  const first = input('SO-002').revisions[0].operations.reduce((a, b) => b.start < a.start ? b : a);
  const scenario = { name: 'mes_timeout', seed: 1, inject: [{ kind: 'mes_timeout', at: { piece: first.piece, step: first.step }, call: 'track_in', times: 1 }] };
  const d = env.driver();
  await d.create(input('SO-002', scenario));
  await d.start();
  let seen = null;
  await frames(d, env.fake, { until: () => d.batch.state.operations[first.id].trackIn, onFrame: () => {
    const op = model('SO-002', d.batch).rows.flatMap(r => r.ops).find(o => o.id === first.id);
    if (op.mesIn === 'pending' && op.actual === 'none') seen ??= op;
  } });
  assert.deepEqual(seen && [seen.recognition, seen.mesIn, seen.actual], ['match', 'pending', 'none']);
  const op = model('SO-002', d.batch).rows.flatMap(r => r.ops).find(o => o.id === first.id);
  assert.deepEqual([op.mesIn, op.actual], ['confirmed', 'running']);
  assert.equal(op.mesOut, null, '還沒到出站點');
});

// 主企劃 9.4：切單後新批首次加工前，看板與甘特圖全換成新批；舊批晚到的辨識與 MES 回應不動新批
test('after switching orders the new batch starts from zero and late replies for the old batch change nothing on it', async t => {
  const env = await setup(t);
  const d = env.driver();
  const a = await d.create(input('SO-001'));
  await d.start();
  await frames(d, env.fake, { until: ended(d) });
  const old = d.batch, oldCounts = ganttCounts(model('SO-001', old));
  const b = await d.create(input('SO-002'), { autoStart: true });
  assert.equal(d.batch.state.published, 1);
  const fresh = d.batch, m = model('SO-002', fresh), counts = ganttCounts(m);
  assert.match(m.heading, new RegExp(`${b.id} · SO-002 · 第 1 版`));
  assert.deepEqual([counts.planned, counts.actual, counts.mesIn, counts.mesOut, counts.recognition.match], [18, 0, 0, 0, 0]);
  assert.ok(m.rows.flatMap(r => r.ops).every(op => fresh.run.revisions[0].operations.some(o => o.id === op.id)), '沒有舊批的色條');
  assert.deepEqual(m.rows.filter(r => r.kind === 'station').map(r => r.id), Object.keys(configOf('SO-002').stations));
  const order = orderSummary(fresh, ORDERS['SO-002'], simOf('SO-002').stats.completedAtMinutes);
  assert.deepEqual([order.done, order.total], [0, 6]);
  assert.equal(recognitionStats(fresh).reads, 0);

  // 舊批 P03 晚到的辨識與 MES 回應
  const p03 = old.run.revisions[0].operations.find(op => op.piece === 'P03');
  const late = await env.api.event(a.id, { event_id: `${a.id}:${p03.id}:recognition:2`, production_run_id: a.id, order_id: 'SO-001',
    schedule_revision: 1, type: 'recognition.completed', sim_tick: p03.start, operation_id: p03.id, attempt: 2, station: p03.station,
    step: p03.step, expected_piece: 'P03', reading: { datamatrix: { text: null, confidence: 0 }, ocr: { text: null, confidence: 0 } }, result: 'unreadable' });
  assert.equal(late.code, 'final');
  const resend = await env.api.mes(a.id, 'track_in', { operation_id: p03.id });
  assert.equal(resend.ok, true, '用原交易 ID 核對，拿回原結果');
  const signature = viewSignature(d.batch);
  await d.settled();
  assert.equal(d.batch.run.id, b.id);
  assert.equal(viewSignature(d.batch), signature, '新批沒有因為舊批的回應變動');
  const replay = await env.api.get(a.id);
  assert.deepEqual(ganttCounts(model('SO-001', replay)), oldCounts, '舊批照樣可以回看，數字不變');
  assert.deepEqual(pieceStatus(replay).map(p => p.status), Array(6).fill('done'));
});

test('latency summary is the 95th percentile and the maximum', () => {
  assert.deepEqual(latencySummary([]), { count: 0, p95: null, max: null });
  const samples = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.deepEqual(latencySummary(samples), { count: 100, p95: 95, max: 100 });
  assert.deepEqual(latencySummary([7]), { count: 1, p95: 7, max: 7 });
});

test('a layout with a handoff stand gets a handoff row: one bar per piece set down there, from placing to picking', () => {
  const config = factoryConfig(southCell(), ORDERS['SO-001']), sim = buildSimulation(config);
  const rows = ganttModel(config, sim).rows.filter(r => r.kind === 'handoff');
  assert.deepEqual(rows.map(r => r.id), config.handoffs.map(h => h.id));
  const placed = sim.events.filter(e => e.type === 'placed' && config.handoffFaces[e.dest]).length;
  assert.ok(placed > 0, '這個布局真的有經過交接台');
  assert.equal(rows.reduce((n, r) => n + r.bars.length, 0), placed);
  assert.ok(rows.flatMap(r => r.bars).every(b => b.end > b.start && b.category === 'dwell'));
});
