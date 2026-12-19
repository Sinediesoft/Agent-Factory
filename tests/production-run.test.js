import assert from 'node:assert/strict';
import test from 'node:test';
import { ORDERS } from '../src/config.js';
import { factoryConfig, restoreFactoryLayout } from '../src/factory-layout.js';
import { DEFAULT_SETTINGS, check, foldRun, makeEvent, newRun, nextAction, operationsOf } from '../src/production-run.js';
import { judge } from '../src/recognition.js';
import { BASELINE, readingFor } from '../src/scenario-readings.js';
import { buildSimulation } from '../src/sim.js';

const now = new Date('2026-12-19T02:00:00Z');
const simOf = orderId => buildSimulation(factoryConfig(restoreFactoryLayout(null), ORDERS[orderId]));
const runOf = (orderId, scenario = BASELINE, id = 'prod-20261219-001') =>
  newRun({ id, orderId, date: '20261219', sim: simOf(orderId), scenario });

// 同步版的驅動端：照 nextAction 做，MES 一律立即確認。events 可以接在既有事件後面（例如人按了恢復）。
function drive(run, events = []) {
  events = [...events];
  const add = (type, fields) => events.push(makeEvent(run, events.length + 1, type, fields, now));
  if (!events.length) add('production.started', { sim_tick: 0 });
  const trace = [];
  for (let guard = 0; guard < 10000; guard++) {
    const state = foldRun(run, events), action = nextAction(run, state);
    if (!action) return { events, state, trace };
    trace.push({ clock: state.tick, action });
    const { kind, tick, operation } = action;
    if (kind === 'read') {
      const reading = readingFor({ scenario: run.scenario, operation, attempt: action.attempt, code: run.recipeCode, date: run.date });
      const { result } = judge(reading, { code: run.recipeCode, piece: operation.piece, date: run.date }, run.settings.thresholds);
      add('recognition.completed', { sim_tick: tick, operation_id: operation.id, attempt: action.attempt,
        station: operation.station, step: operation.step, expected_piece: operation.piece, reading, result, scenario: run.scenario.name });
    } else if (kind === 'interlock') add('interlock.raised', { sim_tick: tick, operation_id: operation.id, reason: action.reason });
    else if (kind === 'complete') add('production.completed', { sim_tick: tick });
    else add(`mes.${kind}`, { sim_tick: tick, operation_id: operation.id, station: operation.station });
  }
  throw new Error('batch did not settle');
}
const one = (kind, extra = {}) => ({ name: kind, seed: 7, inject: [{ at: { step: 'GRIND', piece: 'P03' }, kind, ...extra }] });

test('operations come from the schedule: one per piece and step, between process start and end', () => {
  const sim = simOf('SO-001'), ops = operationsOf(sim);
  assert.equal(ops.length, 42);
  assert.equal(new Set(ops.map(op => op.id)).size, 42);
  const wire = ops.find(op => op.piece === 'P03' && op.step === 'WIRE');
  assert.equal(wire.id, 'P03-WIRE-03');
  assert.equal(wire.station, 'WIRE-01');
  for (const op of ops) {
    const span = sim.spans.filter(s => s.category === 'process' && s.piece === op.piece && s.step === op.step);
    assert.equal(op.start, span[0].start, op.id);
    assert.equal(op.end, span.at(-1).end, op.id);
  }
});

test('a normal batch of each order passes every gate once, in schedule order', () => {
  for (const [orderId, ops, pieces] of [['SO-001', 42, 6], ['SO-002', 18, 6], ['SO-003', 24, 4]]) {
    const run = runOf(orderId), { events, state } = drive(run);
    assert.equal(state.status, 'completed', orderId);
    assert.deepEqual(state.counts, { recognition: { match: ops, mismatch: 0, unreadable: 0, low_confidence: 0 }, trackIn: ops, trackOut: ops });
    assert.equal(state.done.length, pieces);
    const sim = simOf(orderId);
    for (const piece of state.done) {
      const planned = sim.events.filter(e => e.type === 'process_started' && e.piece === piece).map(e => e.machine);
      const tracked = events.filter(e => e.type === 'mes.track_in' && e.operation_id.startsWith(piece)).map(e => e.station);
      assert.deepEqual(tracked, planned, `${orderId} ${piece}`);
    }
    assert.equal(state.tick, sim.durationTicks);
  }
});

test('the clock never passes a gate that is still open', () => {
  const run = runOf('SO-001'), { trace } = drive(run), ops = run.revisions[0].operations;
  let last = 0;
  for (const { clock, action } of trace) {
    assert.ok(clock <= action.tick, `${action.kind} ${action.operation?.id}`);
    assert.ok(action.tick >= last);
    last = action.tick;
    const op = ops.find(o => o.id === action.operation?.id);
    if (action.kind === 'track_out') assert.equal(action.tick, op.end);
    if (action.kind === 'read' || action.kind === 'track_in') assert.equal(action.tick, op.start);
  }
});

test('folding ignores arrival order and repeated events', () => {
  const run = runOf('SO-002'), { events, state } = drive(run);
  let seed = 3;
  const shuffled = [...events].sort(() => ((seed = (seed * 16807) % 2147483647) / 2147483647) - .5);
  assert.deepEqual(foldRun(run, shuffled), state);
  const again = foldRun(run, [...shuffled, events[5], events[20], events[20]]);
  assert.deepEqual({ ...again, ignored: state.ignored }, state);
  assert.equal(again.ignored.duplicate, 3);
});

test('only the current batch and schedule revision move progress, once per event id', () => {
  const run = runOf('SO-002', BASELINE, 'prod-002'), op = run.revisions[0].operations[0];
  const ev = (seq, type, over = {}) => ({ ...makeEvent(run, seq, type, { sim_tick: op.start, operation_id: op.id, station: op.station, attempt: 1, result: 'match' }, now), ...over });
  const events = [
    ev(1, 'production.started', { operation_id: undefined, sim_tick: 0 }),
    ev(2, 'recognition.completed'),
    ev(3, 'recognition.completed', { order_id: 'SO-001', production_run_id: 'prod-001', event_id: 'prod-001:x' }), // 前批 P03 的辨識
    ev(3, 'mes.track_in'),
    ev(3, 'mes.track_in'), // 同次報工重送
    ev(5, 'mes.track_out', { production_run_id: 'prod-001' }), // 前批延遲的報工
    ev(4, 'mes.track_out', { schedule_revision: 0 }), // 舊版排程
    ev(5, 'mes.track_out', { schedule_revision: 2, event_id: 'prod-002:later' }),
  ];
  const state = foldRun(run, events);
  assert.deepEqual(state.ignored, { duplicate: 1, other_batch: 2, other_revision: 2 });
  assert.deepEqual({ ...state.operations[op.id], recognitions: state.operations[op.id].recognitions.length },
    { recognitions: 1, trackIn: true, trackOut: false, replaced: false, release: null });
  assert.equal(state.fault, null);
});

test('an uncertain reading is reread until it matches, and stops the line once rereads run out', () => {
  const op = run => run.revisions[0].operations.find(o => o.piece === 'P03' && o.step === 'GRIND');
  const recovered = runOf('SO-001', one('unreadable', { times: 2 })), ok = drive(recovered);
  assert.equal(ok.state.status, 'completed');
  assert.deepEqual(ok.state.operations[op(recovered).id].recognitions.map(e => e.result), ['unreadable', 'unreadable', 'match']);
  assert.equal(ok.state.counts.trackIn, 42);

  for (const [scenario, reasons, results] of [
    [one('unreadable', { times: 3 }), 'unconfirmed', ['unreadable', 'unreadable', 'unreadable']],
    [one('low_confidence', { times: 3 }), 'unconfirmed', ['low_confidence', 'low_confidence', 'low_confidence']],
    [one('swap', { actual_piece: 'P04' }), 'mismatch', ['mismatch']], // 確認錯件不重讀
  ]) {
    const run = runOf('SO-001', scenario), { events, state } = drive(run), stuck = op(run);
    assert.equal(state.status, 'stopped', scenario.name);
    assert.equal(state.interlock.reason, reasons);
    assert.equal(state.interlock.sim_tick, stuck.start);
    assert.deepEqual(state.operations[stuck.id].recognitions.map(e => e.result), results);
    assert.equal(state.operations[stuck.id].trackIn, false);
    assert.ok(events.every(e => e.sim_tick <= stuck.start), '其他站不推進');
  }
});

// 接在既有事件後面的一筆，seq 接續
const append = (run, events, type, fields = {}) => [...events, makeEvent(run, events.length + 1, type, { sim_tick: foldRun(run, events).tick, ...fields }, now)];

test('completed and terminated are final: later start or resume changes nothing and is reported', () => {
  const done = runOf('SO-002'), finished = drive(done);
  const stopped = runOf('SO-001', one('swap', { actual_piece: 'P04' })), halted = drive(stopped);
  const ended = append(stopped, halted.events, 'production.terminated');
  for (const [run, events, status] of [[done, finished.events, 'completed'], [stopped, ended, 'terminated']]) {
    const before = foldRun(run, events);
    assert.equal(before.status, status);
    for (const type of ['production.started', 'production.resumed', 'production.completed', 'production.terminated']) {
      const extra = append(run, events, type);
      assert.equal(check(run, before, extra.at(-1)), 'final', `${status} ${type}`);
      const after = foldRun(run, extra);
      assert.equal(after.status, status);
      assert.deepEqual(after.fault, { event_id: extra.at(-1).event_id, seq: extra.length, reason: 'final' });
      assert.equal(nextAction(run, after), null);
      assert.deepEqual(after.counts, before.counts);
    }
  }
});

test('a batch starts once from ready, resumes only from a stop whose cause is cleared, and completes only with every gate passed', () => {
  const run = runOf('SO-001', one('swap', { actual_piece: 'P04' }));
  const ready = foldRun(run, []);
  assert.equal(check(run, ready, makeEvent(run, 1, 'production.resumed', { sim_tick: 0 }, now)), 'not_stopped');
  assert.equal(check(run, ready, makeEvent(run, 1, 'production.completed', { sim_tick: 0 }, now)), 'not_running');
  const started = append(run, [], 'production.started');
  assert.equal(check(run, foldRun(run, started), append(run, started, 'production.started').at(-1)), 'not_ready');
  assert.equal(check(run, foldRun(run, started), append(run, started, 'production.completed', { sim_tick: run.revisions[0].durationTicks }).at(-1)), 'gates_open');

  // 錯件停線：沒換件就恢復被拒絕；換件後重新辨識一致，才能恢復並跑完
  const { events, state } = drive(run), stuck = state.interlock.operation_id;
  assert.equal(state.status, 'stopped');
  assert.equal(check(run, state, append(run, events, 'production.resumed').at(-1)), 'cause_unresolved');
  const op = run.revisions[0].operations.find(o => o.id === stuck), attempt = state.operations[stuck].recognitions.length + 1;
  const reading = readingFor({ scenario: run.scenario, operation: op, attempt, code: run.recipeCode, date: run.date, replaced: true });
  const { result } = judge(reading, { code: run.recipeCode, piece: op.piece, date: run.date }, run.settings.thresholds);
  assert.equal(result, 'match');
  const fixed = append(run, events, 'recognition.completed', { sim_tick: op.start, operation_id: op.id, attempt, station: op.station, reading, result });
  assert.equal(foldRun(run, fixed).status, 'stopped', '換件驗證成功仍要按恢復');
  const resumed = drive(run, append(run, fixed, 'production.resumed'));
  assert.equal(resumed.state.status, 'completed');
  assert.equal(resumed.state.fault, null);
  assert.equal(resumed.state.counts.trackIn, 42);
  assert.equal(resumed.state.done.length, 6);
});

test('a terminated batch counts only finished pieces', () => {
  const run = runOf('SO-001', one('swap', { actual_piece: 'P04' })), stopped = drive(run);
  const ended = drive(run, append(run, stopped.events, 'production.terminated'));
  assert.equal(ended.state.status, 'terminated');
  assert.equal(nextAction(run, ended.state), null);
  assert.deepEqual(ended.state.done, stopped.state.done);
  assert.ok(ended.state.done.length < 6);
});

test('gates at the same tick are all read before any report, and one abnormal reading sends none', () => {
  const op = (piece, station) => ({ id: `${piece}-ROUGH-01`, piece, step: 'ROUGH', index: 1, station, start: 10, end: 50 });
  const run = (scenario) => ({ id: 'prod-x', orderId: 'SO-002', recipeCode: 'SP3', date: '20261219', scenario, settings: DEFAULT_SETTINGS,
    revisions: [{ revision: 1, operations: [op('P01', 'CNC-L01'), op('P02', 'CNC-R01')], durationTicks: 60 }] });
  const normal = drive(run(BASELINE)).trace.map(t => `${t.action.kind}:${t.action.operation?.piece ?? ''}`);
  assert.deepEqual(normal, ['read:P01', 'read:P02', 'track_in:P01', 'track_in:P02', 'track_out:P01', 'track_out:P02', 'complete:']);
  const swap = { name: 'swap', seed: 1, inject: [{ at: { step: 'ROUGH', piece: 'P02' }, kind: 'swap', actual_piece: 'P03' }] };
  const { events, state } = drive(run(swap));
  assert.equal(state.status, 'stopped');
  assert.equal(events.filter(e => e.type === 'mes.track_in').length, 0);
});

// CR-02：事件完整、轉移合法才推進。SO-002 第一道工序之前的事件：開始、辨識一致、進站
function firstGate() {
  const run = runOf('SO-002'), { events } = drive(run), ops = run.revisions[0].operations;
  const first = Math.min(...ops.map(o => o.start)), op = ops.find(o => o.start === first);
  const at = type => events.find(e => e.type === type && e.operation_id === op.id);
  return { run, events, op, ops, start: events[0], read: at('recognition.completed'), enter: at('mes.track_in'), leave: at('mes.track_out') };
}
const renumber = list => list.map((e, i) => ({ ...e, seq: i + 1 }));
const faultOf = (run, list) => foldRun(run, list).fault?.reason ?? null;

test('a gap in the sequence stops replay at the gap; once filled the result equals the full log', () => {
  const { run, events, start, enter } = firstGate();
  const gap = foldRun(run, [start, enter]);
  assert.deepEqual(gap.fault, { event_id: enter.event_id, seq: 3, reason: 'missing_seq' });
  assert.equal(gap.counts.trackIn, 0);
  assert.equal(nextAction(run, gap), null);
  const without = events.filter((_, i) => i !== 10);
  assert.equal(faultOf(run, without), 'missing_seq');
  assert.equal(foldRun(run, without).fault.seq, 12);
  assert.deepEqual(foldRun(run, [...without].reverse().concat(events[10])), foldRun(run, events));
  assert.equal(check(run, foldRun(run, [start]), { ...enter, seq: 1 }), 'seq_taken');
});

test('a report is legal only at its gate, at its station, after a matching reading and in order', () => {
  const { run, start, read, enter, leave, op, ops } = firstGate();
  assert.equal(faultOf(run, renumber([start, enter])), 'not_matched', '連號但沒有辨識就進站');
  for (const result of ['unreadable', 'low_confidence', 'mismatch'])
    assert.equal(faultOf(run, renumber([start, { ...read, result }, enter])), 'not_matched', result);
  assert.equal(faultOf(run, renumber([start, read, { ...enter, station: 'GRIND-01' }])), 'wrong_station');
  assert.equal(faultOf(run, renumber([start, read, { ...read, event_id: `${run.id}:x`, attempt: 3 }])), 'wrong_attempt');
  assert.equal(faultOf(run, renumber([start, read, enter, { ...enter, event_id: `${run.id}:again` }])), 'repeat');
  // 未進站直接出站；出站點還沒到就出站
  const later = ops.reduce((a, b) => b.start > a.start ? b : a); // 最後一道，不是下一個關卡
  assert.equal(faultOf(run, renumber([start, read, { ...leave, sim_tick: op.start }])), 'not_tracked_in');
  assert.equal(faultOf(run, renumber([start, read, enter, { ...read, operation_id: later.id, station: later.station, sim_tick: later.start,
    event_id: `${run.id}:${later.id}:recognition:1` }])), 'not_at_gate', '關卡還沒到就讀下一道');
  // 時鐘不倒退、不跨過還沒過的關卡
  assert.equal(faultOf(run, renumber([start, read, enter, { ...start, type: 'interlock.raised', event_id: 'i', sim_tick: op.start - 1 }])), 'time_backwards');
  assert.equal(faultOf(run, renumber([start, { ...start, type: 'production.terminated', event_id: 't', sim_tick: op.start + 1 }])), 'past_gate');
  assert.equal(faultOf(run, renumber([start, read, enter])), null);
});

test('at a shared tick every reading must match before any station reports', () => {
  const op = (piece, station) => ({ id: `${piece}-ROUGH-01`, piece, step: 'ROUGH', index: 1, station, start: 10, end: 50 });
  const run = { id: 'prod-x', orderId: 'SO-002', recipeCode: 'SP3', date: '20261219', scenario: BASELINE, settings: DEFAULT_SETTINGS,
    revisions: [{ revision: 1, operations: [op('P01', 'CNC-L01'), op('P02', 'CNC-R01')], durationTicks: 60 }] };
  const e = (seq, type, fields) => makeEvent(run, seq, type, { sim_tick: 10, ...fields }, now);
  const read = (seq, piece, result) => e(seq, 'recognition.completed', { operation_id: `${piece}-ROUGH-01`, attempt: 1, result,
    station: piece === 'P01' ? 'CNC-L01' : 'CNC-R01' });
  const enter = seq => e(seq, 'mes.track_in', { operation_id: 'P01-ROUGH-01', station: 'CNC-L01' });
  const started = e(1, 'production.started', { sim_tick: 0 });
  assert.equal(faultOf(run, [started, read(2, 'P01', 'match'), enter(3)]), 'gate_unconfirmed', 'P02 還沒讀');
  assert.equal(faultOf(run, [started, read(2, 'P01', 'match'), read(3, 'P02', 'mismatch'), enter(4)]), 'gate_unconfirmed', 'P02 錯件');
  assert.equal(faultOf(run, [started, read(2, 'P01', 'match'), read(3, 'P02', 'match'), enter(4)]), null);
});

// CR-01：改排（schedule.revised）之後，升版前合法入帳的實績照算；之後的事件依新版
// 第 2 版接在第 1 版後面：effectiveSeq 是 schedule.revised 那筆事件的 seq，isolate 是累計的隔離件。
// MES 確認新版（schedule.published）才能恢復；published: false 只發布不確認
const revise = (run, events, { operations = run.revisions.at(-1).operations, isolate = [], published = true } = {}) => {
  const state = foldRun(run, events), seq = events.length + 1;
  const next = { revision: run.revisions.at(-1).revision + 1, effectiveSeq: seq, effectiveTick: state.tick,
    operations, durationTicks: run.revisions.at(-1).durationTicks, isolate };
  const revised = { ...run, revisions: [...run.revisions, next] };
  const out = [...events, makeEvent(revised, seq, 'schedule.revised', { sim_tick: state.tick, revision: next.revision }, now)];
  if (published) out.push(makeEvent(revised, seq + 1, 'schedule.published', { sim_tick: state.tick }, now));
  return { run: revised, events: out };
};

test('a new schedule revision keeps everything reported under the old one, and the rest runs once under the new one', () => {
  const run = runOf('SO-001'), full = drive(run).events;
  // 切在「已有工序出站、另有工序進站還沒出站」的地方停線（例如頁面重新載入）
  const cut = full.findIndex((_, i) => {
    const s = foldRun(run, full.slice(0, i + 1));
    return s.counts.trackOut >= 1 && Object.values(s.operations).some(o => o.trackIn && !o.trackOut) && full[i].type === 'mes.track_in';
  }) + 1;
  const stopped = append(run, full.slice(0, cut), 'interlock.raised', { reason: 'page_reload' });
  const before = foldRun(run, stopped);
  const unconfirmed = revise(run, stopped, { published: false });
  assert.equal(check(unconfirmed.run, foldRun(unconfirmed.run, unconfirmed.events),
    makeEvent(unconfirmed.run, unconfirmed.events.length + 1, 'production.resumed', { sim_tick: before.tick }, now)), 'unpublished',
    'MES 確認第 2 版前不能恢復');
  const v2 = revise(run, stopped), after = foldRun(v2.run, v2.events);
  assert.equal(after.fault, null);
  assert.equal(after.published, 2);
  assert.equal(after.status, 'stopped', '發布新版後仍停線');
  assert.equal(after.tick, before.tick, '停線 tick 不變');
  assert.deepEqual(after.counts, before.counts);
  assert.deepEqual(after.operations, before.operations);
  assert.equal(nextAction(v2.run, after), null, '恢復前不推進');
  assert.deepEqual(foldRun(v2.run, [...v2.events].reverse()), after, '重整後相同');

  // 新版生效後才回來的舊版報工只計數，不推進
  const late = { ...full[cut], seq: v2.events.length + 1, schedule_revision: 1, event_id: `${run.id}:late` };
  const withLate = foldRun(v2.run, [...v2.events, late]);
  assert.equal(withLate.ignored.other_revision, 1);
  assert.deepEqual(withLate.counts, before.counts);

  const ended = drive(v2.run, append(v2.run, v2.events, 'production.resumed'));
  assert.equal(ended.state.status, 'completed');
  assert.equal(ended.state.counts.trackIn, 42);
  assert.equal(ended.state.counts.trackOut, 42);
  assert.equal(ended.events.filter(e => e.type === 'mes.track_in').length, 42, '沒有重複報工');
  assert.equal(new Set(ended.events.map(e => e.event_id)).size, ended.events.length);
  assert.deepEqual(ended.state.done, ['P01', 'P02', 'P03', 'P04', 'P05', 'P06']);
});

test('a revision cannot rewrite reported history, and is published only while stopped', () => {
  const run = runOf('SO-001'), full = drive(run).events.slice(0, 40);
  assert.equal(foldRun(revise(run, full).run, revise(run, full).events).fault.reason, 'not_stopped');
  const stopped = append(run, full, 'interlock.raised', { reason: 'page_reload' }), state = foldRun(run, stopped);
  const reported = run.revisions[0].operations.find(o => state.operations[o.id].trackOut);
  const moved = run.revisions[0].operations.map(o => o === reported ? { ...o, start: o.start + 1 } : o);
  const bad = revise(run, stopped, { operations: moved });
  assert.equal(foldRun(bad.run, bad.events).fault.reason, 'history_changed');
  const jumped = revise(run, stopped, { published: false });
  jumped.events.at(-1).sim_tick += 1;
  jumped.run.revisions[1].effectiveTick += 1;
  assert.equal(foldRun(jumped.run, jumped.events).fault.reason, 'not_at_stop');
  const dropped = revise(run, stopped, { operations: run.revisions[0].operations.filter(o => o !== reported) });
  assert.equal(foldRun(dropped.run, dropped.events).fault.reason, 'history_changed');
});

test('an isolated piece is never counted as finished, and its cancelled operations are not dispatched', () => {
  const run = runOf('SO-001', one('swap', { actual_piece: 'P04' })), { events, state } = drive(run);
  assert.equal(state.interlock.operation_id, 'P03-GRIND-02');
  // 第 2 版：P03 還沒進站的工序取消（P3-6 會由重跑模擬產生，這裡只拿掉）
  const kept = run.revisions[0].operations.filter(o => o.piece !== 'P03' || state.operations[o.id].trackIn);
  const v2 = revise(run, events, { operations: kept, isolate: [{ piece: 'P03', tick: state.tick }] });
  const ended = drive(v2.run, append(v2.run, v2.events, 'production.resumed'));
  assert.equal(ended.state.fault, null);
  assert.equal(ended.state.status, 'completed');
  assert.deepEqual(ended.state.done, ['P01', 'P02', 'P04', 'P05', 'P06']);
  assert.deepEqual(ended.state.isolated, ['P03']);
  assert.equal(ended.events.filter(e => e.type === 'mes.track_in' && e.operation_id.startsWith('P03-')).length,
    kept.filter(o => o.piece === 'P03').length, '取消的工序沒有進站');
  assert.equal(ended.state.counts.trackIn, 42 - 7 + kept.filter(o => o.piece === 'P03').length);
});

// P3-5：MES 停線只收那一道那一種呼叫的重試，入帳也不恢復；人工放行只對停線那一道（CR-02、CR-03）
test('while stopped for MES, only the failed call of that operation is recorded, and the line still needs resume', () => {
  const run = runOf('SO-002'), full = drive(run).events;
  const op = run.revisions[0].operations.find(o => o.piece === 'P01' && o.index === 1);
  const cut = full.findIndex(e => e.type === 'mes.track_in' && e.operation_id === op.id);
  const stop = append(run, full.slice(0, cut), 'interlock.raised', { operation_id: op.id, reason: 'mes_failed', call: 'track_in', sim_tick: op.start });
  const state = foldRun(run, stop);
  const other = run.revisions[0].operations.find(o => o.piece === 'P02' && o.index === 1);
  assert.equal(check(run, state, append(run, stop, 'production.resumed').at(-1)), 'cause_unresolved');
  assert.equal(check(run, state, makeEvent(run, state.seq + 1, 'mes.track_out', { sim_tick: op.end, operation_id: op.id, station: op.station }, now)), 'not_running');
  assert.equal(check(run, state, makeEvent(run, state.seq + 1, 'mes.track_in', { sim_tick: other.start, operation_id: other.id, station: other.station }, now)), 'not_running');
  const retried = [...stop, makeEvent(run, state.seq + 1, 'mes.track_in', { sim_tick: op.start, operation_id: op.id, station: op.station }, now)];
  const after = foldRun(run, retried);
  assert.deepEqual([after.status, after.fault, after.operations[op.id].trackIn], ['stopped', null, true]);
  assert.equal(nextAction(run, after), null, '入帳也不恢復');
  const resumed = drive(run, append(run, retried, 'production.resumed'));
  assert.equal(resumed.state.status, 'completed');
  // P3-5 以前的 MES 停線沒有 call：照舊只看待確認交易，舊批次重播不會變成 fault
  const legacy = append(run, full.slice(0, cut), 'interlock.raised', { operation_id: op.id, reason: 'mes_failed', sim_tick: op.start });
  assert.equal(foldRun(run, append(run, legacy, 'production.resumed')).fault, null);
});

test('a release is recorded only for the stopped operation after an unconfirmed read, and lets exactly that operation track in', () => {
  const run = runOf('SO-002', one('unreadable', { times: 99 })), { events, state } = drive(run);
  const stuck = state.interlock.operation_id, op = run.revisions[0].operations.find(o => o.id === stuck);
  const at = fields => makeEvent(run, state.seq + 1, 'intervention.recorded', { sim_tick: state.tick, operation_id: stuck,
    action: 'release', operator: '王小明', note: '目視確認', ...fields }, now);
  assert.equal(check(run, state, at({ note: '' })), 'note_required');
  assert.equal(check(run, state, at({ operator: ' ' })), 'operator_required');
  assert.equal(check(run, state, at({ operation_id: 'P01-ROUGH-01' })), 'not_allowed');
  assert.equal(check(run, state, at({ action: 'skip' })), 'unknown_action');
  const released = [...events, at()];
  const after = foldRun(run, released);
  assert.equal(after.operations[stuck].release.operator, '王小明');
  assert.equal(check(run, after, { ...at(), seq: after.seq + 1 }), 'repeat');
  const ended = drive(run, append(run, released, 'production.resumed'));
  assert.equal(ended.state.status, 'completed');
  assert.equal(ended.state.operations[stuck].recognitions.length, 3, '放行不補讀，原讀值保留');
  assert.ok(ended.state.operations[stuck].trackIn);
  assert.equal(op.station, ended.events.find(e => e.type === 'mes.track_in' && e.operation_id === stuck).station);
});
