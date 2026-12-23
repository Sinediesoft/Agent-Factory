// 正式批次的驅動端（P3-3；CR-08）：起真的 HTTP 中介（批次帳＋MockMes），驅動端經 productionClient（production-client.js）跑整批。
import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { ORDERS } from '../src/config.js';
import { gateStatuses, scenarioReader } from '../src/production-driver.js';
import { BASELINE } from '../src/scenario-readings.js';
import { ended, frames, input, setup } from './production-harness.js';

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
    // P8-1A。以舊帳本格式逐道核對 HTTP 驅動端送出的事件及 MES 寫入。
    const mesIds = [`${run.id}:schedule:1`];
    const readIds = [];
    for (const op of run.revisions[0].operations) {
      mesIds.push(`${run.id}:${op.id}:track_in`, `${run.id}:${op.id}:track_out`);
      readIds.push(`${run.id}:${op.id}:recognition:1`);
    }
    assert.deepEqual(transactions.map(t => t.event_id).sort(), mesIds.sort());
    assert.deepEqual(events.filter(e => e.type === 'recognition.completed').map(e => e.event_id).sort(), readIds.sort());
    assert.deepEqual(events.filter(e => e.type === 'schedule.published' || e.type.startsWith('mes.')).map(e => e.event_id).sort(), mesIds);
    assert.equal(d.clock.tick, d.clock.durationTicks);
    assert.equal((await env.api.list()).runs[0].id, run.id);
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
  await d.resume('本機操作員');
  assert.equal(d.status(), 'stopped', '進站沒確認、待確認交易沒結清不能恢復');
  assert.match(d.error, /resume 不能做：cause_unresolved/);
  await d.terminate();
  assert.equal(d.status(), 'terminated');
  assert.deepEqual(d.batch.state.done, []);
  assert.equal(d.applyBlock(), null);
  // 再生產一批：新代號，前一批留在歷史
  const next = await d.create(input('SO-002'));
  assert.notEqual(next.id, stopped.id);
  assert.deepEqual((await env.api.list()).runs.map(h => h.status), ['ready', 'terminated']);
});

test('a ready batch that was never started is ended when a new layout is applied', async t => {
  const env = await setup(t);
  const d = env.driver();
  const a = await d.create(input('SO-001'));
  const b = await d.create(input('SO-002'));
  assert.notEqual(a.id, b.id);
  assert.deepEqual((await env.api.list()).runs.map(h => [h.id, h.status]), [[b.id, 'ready'], [a.id, 'terminated']]);
});

// P3-check：連按兩次「建立批次」（或套用後馬上換情境）時兩次建立重疊，第二次的 open 把第一次還在發布的批次換掉
test('overlapping creates run one after another: one ready batch, the earlier one ended, none left unpublished', async t => {
  const env = await setup(t);
  const d = env.driver();
  const first = d.create(input('SO-001'));
  assert.equal(d.busy, true, '建批次時生產列的按鈕停用');
  const [a, b] = await Promise.all([first, d.create(input('SO-001'))]);
  assert.notEqual(a.id, b.id);
  assert.equal(d.batch.run.id, b.id);
  assert.equal(d.batch.state.published, 1);
  assert.equal(d.busy, false);
  assert.deepEqual((await env.api.list()).runs.map(h => [h.id, h.status]), [[b.id, 'ready'], [a.id, 'terminated']]);
});

// 出廠與多臂測試布局都沒有兩道關卡落在同一個 tick（主企劃 7.1 第 3 點）。批次快照只是資料：
// 把 SO-002 兩件第一道工序（不同站）的進站點對齊，經真的中介跑
function sameTickInput(scenario = BASELINE) {
  const { approval, ...data } = input('SO-002', scenario), ops = data.revisions[0].operations;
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

// P4-3：讀值由 reader 給（瀏覽器是辨識相機截圖送 Vision），批次開起來時綁相機並試拍（D7）
const firstOp = orderId => input(orderId).revisions[0].operations.reduce((a, b) => b.start < a.start ? b : a);

test('each read goes through the reader at the gate tick, and the reading it returns is what the ledger records', async t => {
  const env = await setup(t);
  const asked = [];
  const reader = request => {
    asked.push({ operation: request.operation.id, attempt: request.attempt, tick: request.tick, start: request.operation.start, replaced: request.replaced });
    // 讀值中驅動端說是哪一道在讀（監控子畫面的灰燈，P4-4）
    assert.deepEqual(d.wait?.recognizing, { operation_id: request.operation.id, station: request.operation.station, attempt: request.attempt });
    return { ...scenarioReader(request), capture: { id: `${request.run.id}:${request.operation.id}:recognition:${request.attempt}` } };
  };
  const d = env.driver(undefined, { reader });
  await d.create(input('SO-002'));
  await d.start();
  await frames(d, env.fake, { until: ended(d) });
  assert.equal(d.status(), 'completed');
  assert.equal(asked.length, 18);
  assert.ok(asked.every(a => a.tick === a.start && a.attempt === 1 && a.replaced === false), '截圖在工序起點那個 tick');
  const reads = d.batch.events.filter(e => e.type === 'recognition.completed');
  assert.ok(reads.every(e => e.reading.capture.id === e.event_id), '讀值原樣入帳，截圖 ID 就是辨識事件 ID');
  assert.equal(d.wait?.recognizing, undefined, '讀完就清掉');
});

test('a reader that times out or fails counts as unreadable: one miss rereads, three misses stop the line', async t => {
  const env = await setup(t);
  const first = firstOp('SO-002');
  const slow = env.driver(undefined, { readTimeoutMs: 30,
    reader: request => request.operation.id === first.id && request.attempt === 1 ? new Promise(() => {}) : scenarioReader(request) });
  await slow.create(input('SO-002'));
  await slow.start();
  const texts = [];
  await frames(slow, env.fake, { until: ended(slow), onFrame: () => { if (slow.wait) texts.push(slow.wait.text); } });
  assert.equal(slow.status(), 'completed');
  const [miss, hit] = slow.batch.state.operations[first.id].recognitions;
  assert.deepEqual([miss.result, miss.reason, miss.reading.timeout], ['unreadable', 'both', true]);
  assert.equal(hit.result, 'match');
  assert.equal(slow.batch.state.counts.trackIn, 18, '逾時那一次不送進站，重讀一致後才送');

  const down = env.driver(undefined, { reader: () => { throw new Error('Vision 服務：連不上'); } });
  await down.create(input('SO-002'));
  await down.start();
  await frames(down, env.fake, { until: ended(down) });
  assert.equal(down.status(), 'stopped');
  assert.deepEqual([down.batch.state.interlock.reason, down.batch.state.interlock.operation_id], ['unconfirmed', first.id]);
  const reads = down.batch.state.operations[first.id].recognitions;
  assert.equal(reads.length, 3);
  assert.ok(reads.every(r => r.result === 'unreadable' && r.reading.error === 'Vision 服務：連不上'));
  assert.equal(down.batch.transactions.filter(x => x.method === 'track_in').length, 0);
});

test('a batch can start only after MES confirms version 1 and the capture cameras are ready', async t => {
  const env = await setup(t);
  let finish;
  const slow = env.driver(undefined, { prepare: () => new Promise(resolve => { finish = resolve; }) });
  let opened = null;
  const created = slow.create(input('SO-002'), { autoStart: true, onOpen: run => { opened = [run.id, slow.batch.state.published]; } });
  for (const end = Date.now() + 5000; !slow.batch?.state.published && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(slow.status(), 'ready');
  assert.equal(slow.batch.state.published, 1, 'MES 先確認了');
  assert.equal(slow.cameras.ready, null, '相機還在試拍');
  assert.equal(slow.producible(), false);
  finish({ ok: true });
  await created;
  assert.equal(slow.status(), 'running', '相機就緒後自動開始（三單展示）');
  assert.deepEqual(opened, [slow.batch.run.id, 0], 'onOpen 在發布派工之前（P4-5：三單展示從這裡開始記各項時間）');

  const broken = env.driver(undefined, { prepare: async () => ({ ok: false, error: 'CNC-01 試拍失敗：畫面一片空白' }) });
  await broken.create(input('SO-002'), { autoStart: true });
  assert.equal(broken.status(), 'ready');
  assert.equal(broken.producible(), false);
  assert.match(broken.error, /辨識相機沒有就緒：CNC-01 試拍失敗/);
  await broken.start();
  assert.equal(broken.status(), 'ready', '按開始生產也不會開始');
});

test('P4-5: late replies to the previous batch after a switch change nothing in the current batch, and the old batch stays readable', async t => {
  const env = await setup(t);
  const d = env.driver();
  const old = await d.create(input('SO-001'));
  await d.start();
  await frames(d, env.fake, { until: ended(d) });
  const oldEvents = d.batch.events.length;
  const current = await d.create(input('SO-002'), { autoStart: true });
  await frames(d, env.fake, { until: () => d.batch.state.counts.trackIn >= 3 }); // 新批生產到一半
  const stale = await d.injectStale(old.id);
  assert.equal(stale.recognition, 'final', '完成的舊批不收新的辨識');
  assert.equal(stale.mes, 'replayed', 'MES 進站重送拿到原結果');
  assert.deepEqual([stale.switched, stale.contaminated, stale.progressChanges, stale.oldViewable], [false, 0, 0, true]);
  assert.equal(d.batch.run.id, current.id);
  await frames(d, env.fake, { until: ended(d) });
  assert.deepEqual([d.status(), d.batch.state.counts.trackIn, d.batch.state.counts.recognition.match], ['completed', 18, 18]);
  assert.equal((await env.api.get(old.id)).events.length, oldEvents, '舊批事件沒有多');
});
