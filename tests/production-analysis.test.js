// 請 Hermes 分析（P5-4，P5 計畫 4.3、T14～T15）：點擊當下固定焦點、補送後綁成目標、送出或明示沒送出。
// 批次帳用真的 HTTP 中介跑 SO-002 錯件（跟停線測試同一套），控制器用假的 session 與補送。
import assert from 'node:assert/strict';
import test from 'node:test';
import { bindTarget, analysisMessage, createAnalysis, exceptionRows, focusOf, replicaLine, stopFocus }
  from '../src/production-analysis.js';
import { presetScenario } from '../src/scenario-readings.js';
import { ended, frames, input, setup } from './production-harness.js';

const OPERATOR = '本機操作員';
const UID = 'a204b988-8de6-4795-a115-44fa108da70e';
const scenario = () => presetScenario('swap', input('SO-002').revisions[0].operations);

async function stoppedOnSwap(t) {
  const env = await setup(t);
  const d = env.driver();
  await d.create(input('SO-002', scenario()));
  await d.start();
  await frames(d, env.fake, { until: () => d.status() === 'stopped' });
  return { env, d };
}

const replica = (view, over = {}) => ({ enabled: true, configured: true, source: 'mac', production_run_id: view.run.id,
  run_uid: UID, included: true, state: 'caught_up', local_seq: view.state.seq, synced_seq: view.state.seq, behind_by: null,
  last_progress_at: '2026-12-20T03:00:00Z', last_contact_at: '2026-12-20T03:00:05Z', ...over });

test('the stop and each history row focus on their own event; the click-time progress is kept apart from later events', async t => {
  const { env, d } = await stoppedOnSwap(t);
  const view = structuredClone(d.batch), id = view.run.id;
  const rows = exceptionRows(view);
  assert.deepEqual(rows.map(r => [r.label, r.operation_id, r.piece, r.station]), [
    ['停線（確認錯件）', 'P03-CMM-03', 'P03', 'CMM-01'],
    ['辨識錯件（第 1 次）', 'P03-CMM-03', 'P03', 'CMM-01'],
  ]);
  assert.equal(stopFocus(view), rows[0].seq, '停線面板的焦點是停線那一筆');

  const read = focusOf(view, rows[1].seq);
  assert.ok(read.ok);
  assert.deepEqual(read.focus, { production_run_id: id, order_id: 'SO-002', schedule_revision: 1, local_seq: view.state.seq,
    focus_seq: rows[1].seq, event_id: `${id}:P03-CMM-03:recognition:1`, operation_id: 'P03-CMM-03', piece: 'P03' });
  const text = analysisMessage({ ...read.focus, source: 'mac', run_uid: UID }, read.label);
  assert.match(text, new RegExp(`${id}.*第 ${rows[1].seq} 筆：辨識錯件（第 1 次） · 工件 P03 · CMM-01 CMM · 工序 P03-CMM-03`));
  const reading = view.events.find(e => e.seq === rows[1].seq).reading;
  assert.ok(!text.includes(reading.datamatrix.text) && !text.includes(reading.ocr.text), '讀值不拼進問題');
  for (const item of ['預期工件', '實讀工件', '微碼全文', '信心值', '本機操作員'])
    assert.ok(text.includes(item), `問題要求回答列出${item}`);

  // 換件、再讀一致、復線、完工之後再點同一列：焦點不變，進度是這一次點擊時的
  await d.replace(OPERATOR);
  await d.reread(OPERATOR);
  await d.resume(OPERATOR);
  await frames(d, env.fake, { until: ended(d) });
  const later = focusOf(d.batch, rows[1].seq);
  assert.deepEqual({ ...later.focus, local_seq: 0 }, { ...read.focus, local_seq: 0 });
  assert.ok(later.focus.local_seq > read.focus.local_seq);
  assert.deepEqual(exceptionRows(d.batch).slice(0, 1).map(r => [r.label, r.operator]), [['處置 換件', OPERATOR]],
    '人做的處置也是一列；之後一致的重讀與復線不算異常');
  assert.equal(focusOf(d.batch, 9999).ok, false);
});

test('a target needs sync configured, this run included and its UID; the UI states every replica state itself', () => {
  const view = { run: { id: 'prod-20261220-011' }, state: { seq: 61 } };
  const focus = { production_run_id: view.run.id, local_seq: 61, focus_seq: 29 };
  assert.match(bindTarget(focus, { enabled: false, configured: false }).reason, /沒有開/);
  assert.match(bindTarget(focus, { enabled: true, configured: false, problem: '未設定 HERMES_FACTORY_URL' }).reason, /HERMES_FACTORY_URL/);
  assert.match(bindTarget(focus, replica(view, { included: false, run_uid: UID })).reason, /不在履歷同步範圍/);
  assert.match(bindTarget(focus, replica({ ...view, run: { id: 'prod-20261220-017' } })).reason, /不是這一批/);
  assert.deepEqual(bindTarget(focus, replica(view)).target, { source: 'mac', run_uid: UID, ...focus });

  const line = over => replicaLine(replica(view, over));
  assert.equal(line({}).level, 'ok');
  assert.match(line({}).text, /^副本已追上第 61 筆 · 最後推進 \d\d:\d\d:\d\d · 聯絡 \d\d:\d\d:\d\d$/);
  assert.deepEqual([line({ state: 'behind', synced_seq: 40, behind_by: 21 }).level, line({ state: 'behind', synced_seq: 40, behind_by: 21 }).text.split(' · ')[0]],
    ['warn', '副本至少落後 21 筆（本機 61、副本 40）']);
  assert.match(line({ state: 'unknown', synced_seq: 61 }).text, /^無法確認副本是否最新，最後已知到第 61 筆/);
  assert.deepEqual([line({ state: 'conflict', synced_seq: 28, blocked: 'remote_ahead' }).level,
    line({ state: 'conflict', synced_seq: 28, blocked: 'remote_ahead' }).text.split(' · ')[0]],
  ['down', '副本衝突（remote_ahead），最後可信第 28 筆，這批停止推論']);
  assert.equal(line({ paused: 'unauthorized' }).level, 'down', '連線暫停不能顯示成正常');
  assert.match(line({ paused: 'unauthorized' }).text, /連線暫停（unauthorized）/);
  assert.deepEqual(replicaLine(null), { level: 'off', text: '履歷副本：還沒讀到同步狀態' });
  assert.equal(replicaLine({ enabled: false, configured: false }).text, '履歷副本：同步沒有開');
});

// 假的 session：只看連線、忙碌與送出的內容。busy 時 send 回 null，跟 hermes-session.js 一樣
function fakeSession() {
  const s = { link: { status: 'online', text: '已連線' }, state: { outbox: null }, busy: false, sent: [],
    active: () => s.busy,
    send(text, analysis) { if (s.busy) return null; s.sent.push({ text, analysis }); s.busy = true; return `req-${s.sent.length}`; } };
  return s;
}
// 補送：回覆由測試放行，記下每次請求
function fakeSync() {
  const calls = [];
  const sync = body => new Promise(resolve => calls.push({ body, resolve }));
  return { sync, calls };
}
const flush = () => new Promise(resolve => setImmediate(resolve));
const swapView = () => ({
  run: { id: 'prod-20261220-011', orderId: 'SO-002', revisions: [{ revision: 1, operations: [
    { id: 'P03-CMM-03', piece: 'P03', station: 'CMM-01', step: 'CMM' }] }] },
  state: { seq: 30 },
  events: [{ seq: 29, type: 'recognition.completed', event_id: 'prod-20261220-011:P03-CMM-03:recognition:1', schedule_revision: 1,
    operation_id: 'P03-CMM-03', station: 'CMM-01', step: 'CMM', expected_piece: 'P03', attempt: 1, result: 'mismatch', sim_tick: 1 },
  { seq: 30, type: 'interlock.raised', event_id: 'prod-20261220-011:interlock:30', schedule_revision: 1, reason: 'mismatch',
    operation_id: 'P03-CMM-03', sim_tick: 1 }],
});

test('one click syncs this run first, sends once with the fixed target, and a refused send keeps the target for retry', async () => {
  const session = fakeSession(), { sync, calls } = fakeSync(), view = swapView();
  const analysis = createAnalysis({ session, sync });
  const job = analysis.ask(view, 29);
  assert.equal(job.phase, 'syncing');
  assert.match(analysis.block(view), /補送上一個/, '補送中不收第二次點擊');
  assert.equal(analysis.ask(view, 29).phase, 'unsent');
  assert.equal(calls.length, 1, '雙擊只補送一次');
  assert.deepEqual(calls[0].body, { production_run_id: view.run.id, target_seq: 30 });

  // 補送等待中復線、進件：目標仍是點擊時的
  view.events.push({ seq: 31, type: 'production.resumed', schedule_revision: 1, sim_tick: 2 });
  view.state.seq = 31;
  calls[0].resolve({ ok: true, hermes: replica({ run: { id: view.run.id }, state: { seq: 30 } }, { state: 'behind', synced_seq: 28, behind_by: 2 }) });
  await flush();
  assert.equal(job.phase, 'sent');
  assert.equal(session.sent.length, 1);
  const { analysis: sent } = session.sent[0];
  assert.deepEqual(sent.production, { source: 'mac', run_uid: UID, production_run_id: view.run.id, order_id: 'SO-002',
    schedule_revision: 1, local_seq: 30, focus_seq: 29, event_id: 'prod-20261220-011:P03-CMM-03:recognition:1',
    operation_id: 'P03-CMM-03', piece: 'P03' });
  assert.equal(sent.replica.state, 'behind', '落後也送出，副本狀態跟著回合顯示');
  assert.match(analysis.block(view), /還在處理上一個請求/);

  // Hermes 忙著：不送、明說沒送出，保留同一份目標；空下來後重試送同一份
  session.busy = false;
  const second = analysis.ask(view, 30);
  session.busy = true;
  calls[1].resolve({ ok: true, hermes: replica(view) });
  await flush();
  assert.deepEqual([second.phase, second.reason], ['unsent', 'Hermes 還在處理上一個請求，沒有送出']);
  assert.equal(session.sent.length, 1);
  assert.equal(analysis.retry(), null, '還在忙不重試');
  session.busy = false;
  analysis.retry();
  assert.deepEqual(calls[2].body, { production_run_id: view.run.id, target_seq: 31, run_uid: UID });
  calls[2].resolve({ ok: true, hermes: replica(view) });
  await flush();
  assert.equal(second.phase, 'sent');
  assert.equal(session.sent[1].analysis.production, second.target, '重試送的是同一份目標');
  assert.deepEqual([second.target.focus_seq, second.target.local_seq], [30, 31]);
});

test('an offline chat, a missing sync, an excluded run or a dead dev server never sends, and says why', async () => {
  const view = swapView();
  const cases = [
    { name: 'Hermes 連不上', link: { status: 'offline', text: '未設定 Hermes 密鑰' }, expect: /^Hermes 連不上：未設定 Hermes 密鑰/, syncs: 0 },
    { name: '同步沒開', reply: { ok: true, hermes: { enabled: false, configured: false } }, expect: /同步沒有開.*沒有送出/ },
    { name: '不在範圍', reply: { ok: false, code: 'not_included', hermes: replica(view, { included: false }) }, expect: /不在履歷同步範圍（.*），沒有送出/ },
    { name: 'dev server 不在', reply: { status: 0, ok: false, code: 'offline', message: 'fetch failed' }, expect: /補送失敗（fetch failed），沒有送出/ },
    // 遠端比還原後的本機新：Agent 不知道這批被封鎖，副本多出的事件不是本機的事實（契約第 1 節）
    { name: '遠端超前', reply: { ok: true, hermes: replica(view, { state: 'conflict', blocked: 'remote_ahead 遠端 61／來源 61 > 本機 30', remote_ahead: true }) },
      expect: /副本比本機新.*沒有送出/ },
  ];
  for (const c of cases) {
    const session = fakeSession(), { sync, calls } = fakeSync();
    if (c.link) session.link = c.link;
    const analysis = createAnalysis({ session, sync });
    const job = analysis.ask(view, 29);
    if (c.reply) { calls[0].resolve(c.reply); await flush(); }
    assert.equal(job.phase, 'unsent', c.name);
    assert.match(job.reason, c.expect, c.name);
    assert.equal(calls.length, c.syncs ?? 1, c.name);
    assert.equal(session.sent.length, 0, `${c.name}：不送訊息`);
  }
  // 看板讀到這批不在範圍：按鈕先停用，不必點下去才知道
  const analysis = createAnalysis({ session: fakeSession(), sync: fakeSync().sync,
    statusOf: () => replica(view, { included: false }) });
  assert.equal(analysis.block(view), '這一批不在履歷同步範圍');
  const ahead = createAnalysis({ session: fakeSession(), sync: fakeSync().sync,
    statusOf: () => replica(view, { state: 'conflict', remote_ahead: true }) });
  assert.match(ahead.block(view), /副本比本機新/);
  // 自由履歷查詢沒有目標，問的可能就是那一批：有任何一批遠端超前就停用
  const free = { remote_ahead_runs: [] }, asking = createAnalysis({ session: fakeSession(), sync: fakeSync().sync, current: () => free });
  assert.equal(asking.freeBlock(), null);
  free.remote_ahead_runs = [view.run.id];
  assert.match(asking.freeBlock(), new RegExp(`^${view.run.id}：副本比本機新`));
  assert.equal(createAnalysis({ session: fakeSession(), sync: fakeSync().sync }).freeBlock(), null, '還沒讀到狀態');
});
