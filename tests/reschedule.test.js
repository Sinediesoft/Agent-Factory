// 隔離與中途重排（P3-6，主企劃 7.1.1、11.4 第 4 列；計畫 D3、D4；CR-01）
import test from 'node:test';
import assert from 'node:assert/strict';
import { ORDERS } from '../src/config.js';
import { factoryConfig, restoreFactoryLayout } from '../src/factory-layout.js';
import { ganttCounts, ganttModel } from '../src/gantt.js';
import { orderSummary, pieceHistory } from '../src/production-board.js';
import { check, foldRun, makeEvent, newRun, nextAction, operationsOf } from '../src/production-run.js';
import { judge } from '../src/recognition.js';
import { reschedule, snapshotOf } from '../src/reschedule.js';
import { BASELINE, presetScenario, readingFor } from '../src/scenario-readings.js';
import { buildSimulation, validateSimulation } from '../src/sim.js';
import { ended, frames, input, setup } from './production-harness.js';
import { southCell } from './rail-cells.js';

const OPERATOR = '本機操作員';
const now = new Date('2026-12-19T02:00:00Z');
const configOf = (orderId, layout = restoreFactoryLayout(null)) => factoryConfig(layout, ORDERS[orderId]);

// 原型的 252 個案例（計畫「實測基準」）：三單出廠布局與雙軌道交接布局，每件每道工序的起點與終點各隔離一次
test('isolating at every process start and end (three orders and southCell, 252 cases) keeps everything before the stop', () => {
  let cases = 0, slowest = 0;
  for (const [orderId, layout] of [['SO-001'], ['SO-002'], ['SO-003'], ['SO-001', southCell()]]) {
    const config = configOf(orderId, layout), base = buildSimulation(config), ops = operationsOf(base);
    for (const op of ops) for (const tick of [op.start, op.end]) {
      cases++;
      const label = `${orderId}${layout ? ' southCell' : ''} ${op.id} @${tick}`;
      const began = performance.now();
      const sim = buildSimulation(config, { isolate: [{ piece: op.piece, tick }] });
      slowest = Math.max(slowest, performance.now() - began);
      assert.equal(snapshotOf(sim, tick), snapshotOf(base, tick), `${label}：停線前的事件、任務、動作逐筆相同`);
      assert.deepEqual(validateSimulation(sim), [], label);
      assert.deepEqual(sim.isolated.map(x => [x.piece, x.at]), [[op.piece, tick === op.start ? 'start' : 'end']], label);
      assert.equal(sim.stats.piecesDone, base.pieces.length - 1, `${label}：其餘工件全部完工`);
      // 已開始的工序原樣保留（沒有重做）；隔離件沒有停線之後的工序（沒有多做）
      const next = new Map(operationsOf(sim).map(o => [o.id, o]));
      for (const o of ops.filter(o => o.start < tick)) assert.deepEqual(next.get(o.id), o, `${label}：${o.id} 不變`);
      assert.ok(operationsOf(sim).filter(o => o.piece === op.piece).every(o => o.start < tick), `${label}：隔離件的後續取消`);
    }
  }
  assert.equal(cases, 252);
  assert.ok(slowest < 200, `重跑一次最慢 ${slowest.toFixed(1)} ms`);
});

// 同步版的驅動端：照 nextAction 做，MES 一律立即確認
function drive(run, events) {
  events = [...events];
  const add = (type, fields) => events.push(makeEvent(run, events.length + 1, type, fields, now));
  if (!events.length) add('production.started', { sim_tick: 0 });
  for (let guard = 0; guard < 10000; guard++) {
    const state = foldRun(run, events), action = nextAction(run, state);
    if (!action) return { events, state };
    const { kind, tick, operation } = action;
    if (kind === 'read') {
      const reading = readingFor({ scenario: run.scenario, operation, attempt: action.attempt, code: run.recipeCode, date: run.date });
      const { result } = judge(reading, { code: run.recipeCode, piece: operation.piece, date: run.date }, run.settings.thresholds);
      add('recognition.completed', { sim_tick: tick, operation_id: operation.id, attempt: action.attempt,
        station: operation.station, expected_piece: operation.piece, reading, result });
    } else if (kind === 'interlock') add('interlock.raised', { sim_tick: tick, operation_id: operation.id, reason: action.reason });
    else if (kind === 'complete') add('production.completed', { sim_tick: tick });
    else add(`mes.${kind}`, { sim_tick: tick, operation_id: operation.id, station: operation.station });
  }
  throw new Error('batch did not settle');
}
const append = (run, events, type, fields = {}) => [...events, makeEvent(run, events.length + 1, type, { sim_tick: foldRun(run, events).tick, ...fields }, now)];
// 批次帳做的事：新版接在快照後面、記 schedule.revised；published 時再記 MES 確認
function revise(run, events, plan, { published = true } = {}) {
  const state = foldRun(run, events), seq = state.seq + 1;
  const revised = { ...run, revisions: [...run.revisions, { ...plan, effectiveSeq: seq, effectiveTick: state.tick }] };
  let out = append(revised, events, 'schedule.revised', { revision: plan.revision });
  out[out.length - 1].schedule_revision = plan.revision;
  if (published) out = append(revised, out, 'schedule.published', {});
  return { run: revised, events: out };
}

// 停在進站（錯件）與停在出站（MES 失敗）各一次，三單都跑：新版通過批次帳的 check，MES 確認前不能恢復，恢復後少一件完工
test('a rescheduled revision passes the ledger check, needs MES confirmation, and finishes every other piece once', () => {
  for (const orderId of Object.keys(ORDERS)) {
    const config = configOf(orderId), sim = buildSimulation(config), ops = operationsOf(sim);
    const swap = presetScenario('swap', ops), target = ops.find(o => o.piece === 'P03' && o.step === swap.inject[0].at.step);
    const atStart = newRun({ id: 'prod-20261219-001', orderId, date: '20261219', sim, scenario: swap });
    const plain = newRun({ id: 'prod-20261219-002', orderId, date: '20261219', sim, scenario: BASELINE });
    const full = drive(plain, []).events;
    const cut = full.findIndex(e => e.type === 'mes.track_out' && e.operation_id === target.id);
    const stops = [
      [atStart, drive(atStart, []).events, target.start],
      [plain, append(plain, full.slice(0, cut), 'interlock.raised',
        { operation_id: target.id, reason: 'mes_failed', call: 'track_out', sim_tick: target.end }), target.end],
    ];
    for (const [run, events, tick] of stops) {
      const label = `${orderId} @${tick === target.start ? '進站' : '出站'}`, state = foldRun(run, events);
      assert.deepEqual([state.status, state.interlock.operation_id, state.tick], ['stopped', target.id, tick], label);
      const out = reschedule(run, state, config);
      assert.equal(out.ok, true, `${label}：${out.message}`);
      assert.deepEqual(out.plan.isolate, [{ piece: 'P03', tick }]);
      const unconfirmed = revise(run, events, out.plan, { published: false });
      const pending = foldRun(unconfirmed.run, unconfirmed.events);
      assert.equal(pending.fault, null, label);
      assert.equal(check(unconfirmed.run, pending, makeEvent(unconfirmed.run, pending.seq + 1, 'production.resumed', { sim_tick: tick }, now)),
        'unpublished', `${label}：MES 確認第 2 版前不能恢復`);
      const v2 = revise(run, events, out.plan);
      const finished = drive(v2.run, append(v2.run, v2.events, 'production.resumed')).state;
      assert.equal(finished.fault, null, label);
      assert.equal(finished.status, 'completed', label);
      assert.deepEqual(finished.isolated, ['P03'], label);
      assert.equal(finished.done.length, ORDERS[orderId].quantity - 1, `${label}：完工少一件`);
      assert.ok(!finished.done.includes('P03'), `${label}：隔離件不算完工`);
      const later = ops.filter(o => o.piece === 'P03' && o.index > target.index);
      assert.ok(later.every(o => !finished.operations[o.id].trackIn), `${label}：取消的工序沒有派發`);
      assert.equal(finished.operations[target.id].trackOut, false, `${label}：隔離那一道不送出站`);
    }
  }
});

test('rescheduling refuses when the batch record no longer matches the program, or the stop is not on a piece', () => {
  const config = configOf('SO-001'), sim = buildSimulation(config);
  const run = newRun({ id: 'prod-20261219-001', orderId: 'SO-001', date: '20261219', sim,
    scenario: presetScenario('swap', operationsOf(sim)) });
  const { events, state } = drive(run, []);
  const moved = { ...run, revisions: [{ ...run.revisions[0], operations: run.revisions[0].operations.map((o, i) => i ? o : { ...o, end: o.end + 1 }) }] };
  assert.equal(reschedule(moved, state, config).code, 'recomputed');
  const reload = newRun({ id: 'prod-20261219-002', orderId: 'SO-001', date: '20261219', sim, scenario: BASELINE });
  const stopped = append(reload, drive(reload, []).events.slice(0, 20), 'interlock.raised', { reason: 'page_reload' });
  assert.equal(reschedule(reload, foldRun(reload, stopped), config).code, 'no_piece');
  // 已經隔離過的件不能再隔離一次
  const v2 = revise(run, events, reschedule(run, state, config).plan);
  assert.equal(foldRun(v2.run, v2.events).isolated[0], 'P03');
});

// 經真的 HTTP 中介跑：SO-001 錯件停在 P03 線割，另一站正在加工；隔離並重排後那台機台接續原進度，恢復後完工 5、隔離 1
test('isolate and reschedule through the ledger: revision 2 confirmed by MES, five finished, one isolated', async t => {
  const env = await setup(t), d = env.driver();
  const ops = input('SO-001').revisions[0].operations, target = ops.find(o => o.id === 'P03-WIRE-03');
  await d.create(input('SO-001', presetScenario('swap', ops)));
  await d.start();
  await frames(d, env.fake, { until: ended(d) });
  assert.equal(d.batch.state.interlock.operation_id, target.id);
  const busy = ops.filter(o => o.station !== target.station && o.start < target.start && target.start < o.end);
  assert.ok(busy.length, '停線時另一站正在加工');
  const before = d.batch.events.map(e => e.event_id);
  let can = d.dispositions({ operator: OPERATOR });
  assert.deepEqual([can.isolate, can.resume], [null, 'cause_unresolved']);
  assert.equal(d.dispositions({ operator: '' }).isolate, 'operator_required');

  await d.isolate(OPERATOR);
  const { state, run } = d.batch;
  assert.equal(d.error, null);
  assert.deepEqual([state.status, state.revision, state.published, state.isolated], ['stopped', 2, 2, ['P03']], '發布第 2 版、MES 確認後仍停線');
  assert.deepEqual(run.revisions.map(r => [r.revision, r.effectiveTick]), [[1, 0], [2, target.start]]);
  assert.deepEqual(d.batch.events.slice(0, before.length).map(e => e.event_id), before, '停線前的紀錄不變');
  assert.deepEqual(d.batch.events.slice(before.length).map(e => [e.type, e.operator ?? null]),
    [['schedule.revised', OPERATOR], ['schedule.published', null]]);
  for (const o of busy) assert.deepEqual(run.revisions[1].operations.find(x => x.id === o.id), o, `${o.station} 接續原進度`);
  assert.equal(d.isolation.revision, 2);
  can = d.dispositions({ operator: OPERATOR });
  assert.deepEqual([can.isolate, can.resume, can.replace, can.reread], ['isolated', null, 'isolated', 'isolated']);
  const model = ganttModel(configOf('SO-001'), buildSimulation(configOf('SO-001'), { isolate: run.revisions[1].isolate }), d.batch);
  assert.equal(model.heading, `批次 ${run.id} · SO-001 · 第 2 版`);
  assert.deepEqual(model.dividers, [{ tick: target.start, revision: 2 }]);
  const cancelled = ops.filter(o => o.piece === 'P03' && o.index >= target.index).length;
  assert.deepEqual([ganttCounts(model).cancelled, ganttCounts(model).planned], [cancelled, 42 - cancelled]);
  const v1 = ganttModel(configOf('SO-001'), buildSimulation(configOf('SO-001')), d.batch, { revision: 1 });
  assert.deepEqual([v1.revision, v1.dividers.length, ganttCounts(v1).planned], [1, 0, 42], '可以切回看第 1 版');

  await d.resume(OPERATOR);
  await frames(d, env.fake, { until: ended(d) });
  const end = d.batch.state;
  assert.equal(end.status, 'completed');
  assert.deepEqual([end.done, end.isolated], [['P01', 'P02', 'P04', 'P05', 'P06'], ['P03']]);
  assert.deepEqual([end.counts.trackIn, end.counts.trackOut], [42 - cancelled, 42 - cancelled]);
  const done = ganttModel(configOf('SO-001'), buildSimulation(configOf('SO-001'), { isolate: run.revisions[1].isolate }), d.batch);
  assert.deepEqual([ganttCounts(done).recognition.pending, ganttCounts(done).done], [0, 42 - cancelled], '隔離件不再等辨識');
  const p03 = pieceHistory(d.batch, 'P03');
  assert.deepEqual(p03.map(h => [h.id, h.cancelled]), ops.filter(o => o.piece === 'P03').sort((a, b) => a.start - b.start)
    .map(o => [o.id, o.index >= target.index]), 'P03 履歷列出取消的工序');
  assert.deepEqual(p03.find(h => h.id === target.id).readings.map(r => r.result), ['mismatch'], '停線那一站的讀值留著');
  const summary = orderSummary(d.batch, ORDERS['SO-001'], 0);
  assert.deepEqual([summary.done, summary.isolated, summary.open], [5, 1, 0]);
  const records = (await env.api.mes(run.id, 'get_genealogy', { piece: 'P03' })).records;
  assert.equal(records.filter(r => r.kind === 'track_in').length, target.index - 1, 'P03 只有隔離前的進站');
  const others = (await env.api.mes(run.id, 'get_genealogy', { piece: 'P04' })).records;
  assert.ok(others.some(r => r.schedule_revision === 2), '恢復後的報工記在第 2 版');
  assert.ok(others.every(r => r.schedule_revision === (r.sim_tick < target.start ? 1 : 2)), 'MES 的版本跟生效時刻一致');
});

test('when MES rejects revision 2 the line stays stopped; a manual MES retry publishes it, then resume finishes', async t => {
  const env = await setup(t), d = env.driver(), ops = input('SO-001').revisions[0].operations;
  await d.create(input('SO-001', presetScenario('schedule_reject', ops)));
  await d.start();
  await frames(d, env.fake, { until: ended(d) });
  await d.isolate(OPERATOR);
  assert.match(d.error, /schedule_rejected/);
  assert.deepEqual([d.status(), d.batch.state.revision, d.batch.state.published], ['stopped', 2, 1]);
  const can = d.dispositions({ operator: OPERATOR });
  assert.deepEqual([can.resume, can.retry_mes], ['unpublished', null]);
  await d.resume(OPERATOR);
  assert.equal(d.status(), 'stopped', '入口跟按鈕同一個檢查');
  for (let i = 0; i < 5; i++) { env.fake.now += 100; d.advance(env.fake.now); await d.settled(); }
  assert.equal(d.batch.state.counts.trackIn, foldRun(d.batch.run, d.batch.events).counts.trackIn);
  await d.retryMes(OPERATOR);
  assert.deepEqual([d.status(), d.batch.state.published], ['stopped', 2], '重試成功也不自動恢復');
  await d.resume(OPERATOR);
  await frames(d, env.fake, { until: ended(d) });
  assert.deepEqual([d.status(), d.batch.state.done.length, d.batch.state.isolated], ['completed', 5, ['P03']]);
});

test('a reschedule that cannot be computed keeps the stop and the old revision', async t => {
  const env = await setup(t), d = env.driver(), ops = input('SO-001').revisions[0].operations;
  await d.create(input('SO-001', presetScenario('swap', ops), { layout: false }));
  await d.start();
  await frames(d, env.fake, { until: ended(d) });
  const seq = d.batch.state.seq;
  await d.isolate(OPERATOR);
  assert.match(d.error, /隔離重排失敗/);
  assert.deepEqual([d.status(), d.batch.state.revision, d.batch.state.seq, d.batch.run.revisions.length], ['stopped', 1, seq, 1]);
});
