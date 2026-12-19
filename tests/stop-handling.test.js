// 停線與人工處置（P3-5，主企劃 7.1.1、11.3、11.4）：經真的 HTTP 中介（批次帳＋MockMes）跑驅動端。
import test from 'node:test';
import assert from 'node:assert/strict';
import { ORDERS } from '../src/config.js';
import { missingTargets, presetScenario, PRESETS } from '../src/scenario-readings.js';
import { ended, frames, input, setup, simOf } from './production-harness.js';
import { operationsOf } from '../src/production-run.js';
import { batchTrace, pieceHistory } from '../src/production-board.js';

const OPERATOR = '本機操作員';
const opsOf = orderId => input(orderId).revisions[0].operations;
const scenario = (name, inject) => ({ name, seed: 1, inject });
const stopped = d => d.status() === 'stopped';
const genealogy = async (env, d, piece) => (await env.api.mes(d.batch.run.id, 'get_genealogy', { piece })).records;

async function run(env, orderId, sc) {
  const d = env.driver();
  await d.create(input(orderId, sc));
  await d.start();
  await frames(d, env.fake, { until: ended(d) });
  return d;
}
// 每道工序一次有效進站與出站，MES 每道各一筆
function assertOnce(d, orderId) {
  const { state, transactions } = d.batch, gates = ORDERS[orderId].quantity * ORDERS[orderId].recipe.route.length;
  assert.equal(state.status, 'completed');
  assert.deepEqual([state.counts.trackIn, state.counts.trackOut], [gates, gates]);
  assert.equal(transactions.filter(t => t.method !== 'publish_schedule').length, gates * 2);
  assert.ok(transactions.every(t => t.state === 'confirmed'));
}

test('presets resolve to P03 on each order: the third step (wire for PM6 and PC6), all targets present', () => {
  for (const orderId of Object.keys(ORDERS)) {
    const ops = operationsOf(simOf(orderId));
    for (const { name } of PRESETS) assert.deepEqual(missingTargets(presetScenario(name, ops), ops), [], `${orderId} ${name}`);
  }
  assert.deepEqual(presetScenario('swap', operationsOf(simOf('SO-001'))).inject,
    [{ kind: 'swap', at: { step: 'WIRE', piece: 'P03' }, actual_piece: 'P04' }]);
  assert.equal(presetScenario('swap', operationsOf(simOf('SO-002'))).inject[0].at.step, 'CMM');
});

test('a wrong piece stops the whole line at once: no track-in, no release; replace and a matching re-read still need resume', async t => {
  const env = await setup(t);
  const target = opsOf('SO-001').find(op => op.id === 'P03-WIRE-03');
  const d = await run(env, 'SO-001', presetScenario('swap', opsOf('SO-001')));
  const { state } = d.batch;
  assert.ok(stopped(d));
  assert.deepEqual([state.interlock.reason, state.interlock.operation_id], ['mismatch', target.id]);
  assert.equal(state.operations[target.id].recognitions.length, 1, '錯件不重讀');
  assert.equal(state.operations[target.id].trackIn, false);
  assert.equal(d.batch.transactions.some(x => x.event_id.endsWith(`${target.id}:track_in`)), false);
  assert.deepEqual([d.clock.tick, state.tick, state.interlock.sim_tick], [target.start, target.start, target.start], '停線時刻一致');
  const before = state.counts.trackIn;
  for (let i = 0; i < 5; i++) { env.fake.now += 100; d.advance(env.fake.now); await d.settled(); }
  d.play();
  assert.equal(d.batch.state.counts.trackIn, before, '停線中其他站不推進，播放鍵解不開');
  const can = d.dispositions({ operator: OPERATOR, note: '看起來是 P03' });
  assert.deepEqual([can.release, can.resume, can.replace, can.reread, can.retry_mes],
    ['release_forbidden', 'cause_unresolved', null, null, 'not_allowed']);
  await d.release(OPERATOR, '看起來是 P03');
  assert.match(d.error, /release_forbidden/, '入口和按鈕同一個檢查');
  await d.reread(OPERATOR);
  assert.equal(d.batch.state.operations[target.id].recognitions.at(-1).result, 'mismatch', '沒換件再讀還是錯件');
  await d.replace(OPERATOR);
  assert.ok(stopped(d));
  await d.reread(OPERATOR);
  const reads = d.batch.state.operations[target.id].recognitions;
  assert.deepEqual(reads.map(r => r.result), ['mismatch', 'mismatch', 'match']);
  assert.equal(reads.at(-1).operator, OPERATOR);
  assert.ok(stopped(d), '換件驗證成功仍停線');
  assert.equal(d.dispositions({ operator: OPERATOR }).resume, null);
  await d.resume(OPERATOR);
  await frames(d, env.fake, { until: ended(d) });
  assertOnce(d, 'SO-001');
  const wire = (await genealogy(env, d, 'P03')).filter(r => r.operation_id === target.id);
  assert.deepEqual(wire.map(r => r.kind), ['track_in', 'track_out']);
  assert.equal(wire[0].recognition.result, 'match');
  const actions = d.batch.events.filter(e => e.operator).map(e => e.action ?? e.type);
  assert.deepEqual(actions, ['recognition.completed', 'replace', 'recognition.completed', 'production.resumed']);
});

test('unreadable, low confidence and OCR confusion: one failed read is retried and reported once; three exhaust and stop', async t => {
  const env = await setup(t);
  const target = presetScenario('swap', opsOf('SO-002')).inject[0].at;
  const id = opsOf('SO-002').find(op => op.piece === target.piece && op.step === target.step).id;
  for (const kind of ['unreadable', 'low_confidence', 'ocr_confusion']) {
    const once = await run(env, 'SO-002', scenario(kind, [{ kind, at: target, times: 1 }]));
    assertOnce(once, 'SO-002');
    assert.deepEqual(once.batch.state.operations[id].recognitions.map(r => r.result),
      [kind === 'ocr_confusion' ? 'unreadable' : kind, 'match'], kind);
    const out = await run(env, 'SO-002', scenario(kind, [{ kind, at: target, times: 3 }]));
    assert.ok(stopped(out), kind);
    assert.deepEqual([out.batch.state.interlock.reason, out.batch.state.interlock.operation_id], ['unconfirmed', id]);
    assert.equal(out.batch.state.operations[id].recognitions.length, 3, '讀 3 次（重讀 2 次）');
    assert.equal(out.batch.state.operations[id].trackIn, false);
    await out.terminate('operator', { operator: OPERATOR, note: '測試結束' });
  }
});

test('a release needs a reason, counts once for that operation only, and keeps the original reading and the operator in the history', async t => {
  const env = await setup(t);
  const ops = opsOf('SO-002').filter(op => op.piece === 'P03').sort((a, b) => a.index - b.index);
  const [first, second] = ops;
  const d = await run(env, 'SO-002', scenario('blind', [
    { kind: 'unreadable', at: { piece: 'P03', step: first.step }, times: 99 },
    { kind: 'low_confidence', at: { piece: 'P03', step: second.step }, times: 99 }]));
  assert.ok(stopped(d));
  assert.equal(d.batch.state.interlock.operation_id, first.id);
  assert.equal(d.dispositions({ operator: OPERATOR, note: '  ' }).release, 'note_required');
  assert.equal(d.dispositions({ operator: '', note: '目視確認' }).release, 'operator_required');
  await d.release(OPERATOR, '   ');
  assert.match(d.error, /note_required/);
  assert.equal(d.batch.state.operations[first.id].release, null);
  await d.release('王小明', '目視確認是 P03，微碼髒污');
  assert.ok(stopped(d), '放行後仍要按恢復');
  await d.release('王小明', '再放一次');
  assert.match(d.error, /repeat/);
  await d.resume('王小明');
  await frames(d, env.fake, { until: ended(d) });
  assert.ok(stopped(d), '放行只對那一道：下一道讀不到照樣停線');
  assert.equal(d.batch.state.operations[first.id].trackIn, true);
  assert.deepEqual([d.batch.state.interlock.reason, d.batch.state.interlock.operation_id], ['unconfirmed', second.id]);
  assert.equal(d.batch.state.operations[second.id].release, null);
  await d.release(OPERATOR, '尺寸量過一致');
  await d.resume(OPERATOR);
  await frames(d, env.fake, { until: ended(d) });
  assertOnce(d, 'SO-002');
  const records = await genealogy(env, d, 'P03');
  const tracked = records.find(r => r.operation_id === first.id && r.kind === 'track_in');
  assert.equal(tracked.recognition.result, 'unreadable', 'MES 履歷保留原讀值');
  assert.deepEqual([tracked.recognition.release.operator, tracked.recognition.release.note], ['王小明', '目視確認是 P03，微碼髒污']);
  const step = pieceHistory(d.batch, 'P03').find(h => h.id === first.id);
  assert.deepEqual(step.interventions, [{ action: 'release', operator: '王小明', note: '目視確認是 P03，微碼髒污' }]);
  assert.deepEqual([step.readings.length, step.mesIn, step.mesOut], [3, 'confirmed', 'confirmed']);
  assert.ok(batchTrace(d.batch, 200).some(r => r.text === `處置 · 人工放行 ${first.id} · 王小明：目視確認是 P03，微碼髒污`));
  const reads = d.batch.state.operations[first.id].recognitions;
  assert.equal(reads.length, 3);
  assert.ok(reads.every(r => r.reading.datamatrix.text === null));
});

// MES 派工查詢、進站、出站：次數 4 = 第 1 次加自動重試 3 次，全部失敗才停線；人工重試（第 5 次）成功也不自動恢復
for (const call of ['get_dispatch', 'track_in', 'track_out']) {
  test(`MES ${call}: one timeout is retried and reported once; four exhaust, stop the line, and a manual retry does not resume`, async t => {
    const env = await setup(t);
    const op = opsOf('SO-002').find(o => o.piece === 'P03' && o.index === 2);
    const fault = times => scenario('mes', [{ kind: 'mes_timeout', at: { piece: 'P03', step: op.step }, call, times }]);
    assertOnce(await run(env, 'SO-002', fault(1)), 'SO-002');
    const d = await run(env, 'SO-002', fault(4));
    assert.ok(stopped(d));
    const lock = d.batch.state.interlock;
    assert.deepEqual([lock.reason, lock.operation_id, lock.call], ['mes_failed', op.id, call]);
    assert.equal(d.clock.tick, d.batch.state.tick);
    const can = d.dispositions({ operator: OPERATOR, note: '跳過 MES' });
    assert.deepEqual([can.release, can.reread, can.retry_mes], ['release_forbidden', 'not_allowed', null]);
    assert.ok(['cause_unresolved', 'mes_pending'].includes(can.resume));
    await d.resume(OPERATOR);
    assert.ok(stopped(d));
    await d.retryMes(OPERATOR);
    assert.equal(d.error, null, d.error);
    assert.ok(stopped(d), 'MES 重試成功不自動恢復');
    const progress = d.batch.state.operations[op.id];
    assert.ok(call === 'get_dispatch' ? progress.recognitions.length === 1 : progress[call === 'track_in' ? 'trackIn' : 'trackOut']);
    assert.equal(d.batch.state.pending.length, 0);
    assert.equal(d.dispositions({ operator: OPERATOR }).resume, null);
    await d.resume(OPERATOR);
    await frames(d, env.fake, { until: ended(d) });
    assertOnce(d, 'SO-002');
    const records = (await genealogy(env, d, 'P03')).filter(r => r.operation_id === op.id);
    assert.deepEqual(records.map(r => r.kind), ['track_in', 'track_out'], '每道一次有效進出站');
    assert.deepEqual(d.batch.events.filter(e => e.type === 'intervention.recorded').map(e => [e.action, e.result]), [['retry_mes', 'ok']]);
  });
}

test('terminating a stopped batch keeps the reason and operator, stops all work and leaves the next batch its own history', async t => {
  const env = await setup(t);
  const d = await run(env, 'SO-001', presetScenario('swap', opsOf('SO-001')));
  const done = d.batch.state.done.length, events = d.batch.events.length, first = d.batch.run.id;
  await d.terminate('operator', { operator: '王小明', note: '換線來不及，改天重跑' });
  assert.equal(d.status(), 'terminated');
  const end = d.batch.events.at(-1);
  assert.deepEqual([end.type, end.operator, end.note], ['production.terminated', '王小明', '換線來不及，改天重跑']);
  assert.equal(d.batch.state.done.length, done);
  assert.ok(done < 6, '未完成件不算完工');
  for (let i = 0; i < 5; i++) { env.fake.now += 100; d.advance(env.fake.now); await d.settled(); }
  assert.equal(d.batch.events.length, events + 1, '終止後沒有後續事件');
  await d.create(input('SO-001'));
  await d.start();
  await frames(d, env.fake, { until: ended(d) });
  assertOnce(d, 'SO-001');
  const old = await env.api.get(first);
  assert.equal(old.state.status, 'terminated');
  assert.equal(old.events.length, events + 1, '開新批次不覆寫舊履歷');
});

test('duplicate, out-of-order and late deliveries leave one effective track-in and track-out per operation', async t => {
  const env = await setup(t);
  for (const name of ['duplicate', 'out_of_order', 'late']) {
    const d = await run(env, 'SO-002', presetScenario(name, opsOf('SO-002')));
    assertOnce(d, 'SO-002');
    for (const piece of ['P01', 'P03']) {
      const records = await genealogy(env, d, piece);
      assert.equal(records.length, 6, `${name} ${piece}：3 道各一次進出站`);
    }
    const seen = d.deliveries;
    if (name === 'duplicate') {
      assert.equal(seen.length, 2);
      assert.ok(seen.every(x => x.ok && x.replayed), JSON.stringify(seen));
    } else if (name === 'out_of_order') {
      assert.deepEqual(seen.map(x => [x.ok, x.code]), [[false, 'not_tracked_in']]);
    } else assert.deepEqual(seen, []);
  }
});

test('stopped for a wrong piece, the line takes no resume, no other station\'s MES report and no MES retry', async t => {
  const env = await setup(t);
  const d = await run(env, 'SO-002', presetScenario('swap', opsOf('SO-002')));
  assert.ok(stopped(d));
  const seq = d.batch.state.seq;
  const reply = await env.api.event(d.batch.run.id, { event_id: `${d.batch.run.id}:production.resumed:${seq + 1}`,
    production_run_id: d.batch.run.id, order_id: 'SO-002', schedule_revision: 1, type: 'production.resumed', sim_tick: d.batch.state.tick });
  assert.equal(reply.code, 'cause_unresolved');
  const other = opsOf('SO-002').find(o => o.piece !== 'P03' && !d.batch.state.operations[o.id].trackIn);
  assert.equal((await env.api.mes(d.batch.run.id, 'track_in', { operation_id: other.id, manual: true })).code, 'not_running');
  await d.retryMes(OPERATOR);
  assert.match(d.error, /retry_mes 不能做：not_allowed/);
  assert.ok(stopped(d));
});
