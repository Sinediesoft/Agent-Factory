// 面板整合測試（P1-6）：Hermes session 對一個假的 /hermes 伺服器跑三單、斷線、失敗狀態與計時。
// 假伺服器照 Mail-Agent /factory 的行為：送訊息依 client_request_id 去重、SSE 依 Last-Event-ID 續傳、
// 工具結果核對上下文並回同一張收據。斷線、回應遺失、收據遺失由測試決定在哪一刻發生。
import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultResources, restoreFactoryLayout } from '../src/factory-layout.js';
import { createHermesSession } from '../src/hermes-session.js';
import { planTimes } from '../src/hermes-timing.js';
import { foldRun, makeEvent } from '../src/production-run.js';
import { MemoryStorage } from './memory-storage.js';

const encoder = new TextEncoder();
const sse = (id, type, data) => encoder.encode(`id: ${id}\nevent: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
const json = (status, data) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
const later = () => new Date(Date.now() + 60_000).toISOString();

class FakeHermes {
  requests = []; runs = new Map(); taken = []; conversations = new Set(); sends = new Map();
  faults = { loseMessageResponse: 0, loseReceipt: 0, resultStatus: null };
  #n = 0;

  fetch = async (url, { method = 'GET', body, headers = {}, signal } = {}) => {
    const path = url.replace(/^\/hermes/, ''), payload = body ? JSON.parse(body) : null;
    this.requests.push({ method, path, headers, body: payload });
    let m;
    if (method === 'GET' && path === '/queue') return json(200, { mode: 'fifo' });
    if (method === 'POST' && path === '/conversations') {
      const id = `conv-${++this.#n}`;
      this.conversations.add(id);
      return json(201, { id });
    }
    if (method === 'POST' && (m = path.match(/^\/conversations\/([^/]+)\/messages$/))) return this.#message(m[1], payload);
    if (method === 'GET' && (m = path.match(/^\/runs\/([^/]+)\/events$/))) return this.#events(m[1], headers['Last-Event-ID'], signal);
    if (method === 'POST' && (m = path.match(/^\/runs\/([^/]+)\/stop$/))) return json(200, { stopped: this.runs.has(m[1]) });
    if (method === 'POST' && (m = path.match(/^\/runs\/([^/]+)\/tool-results\/([^/]+)$/))) return this.#result(m[1], m[2], payload);
    return json(404, { error: 'not found' });
  };

  #message(cid, { text, client_request_id: requestId, context }) {
    if (!this.conversations.has(cid)) return json(404, { error: '找不到對話' });
    const key = `${cid}:${requestId}`, content = JSON.stringify([text, context]), same = this.sends.get(key);
    if (same && same.content !== content) return json(409, { error: '同一個 client_request_id 的內容不同' });
    if (!same) {
      const id = `run-${++this.#n}`;
      this.runs.set(id, { id, context, events: [], streams: new Set(), calls: new Map(), done: false });
      this.sends.set(key, { content, id });
      if (this.faults.loseMessageResponse) { this.faults.loseMessageResponse -= 1; throw new TypeError('回應遺失'); }
    }
    return json(202, { run_id: this.sends.get(key).id });
  }

  #events(runId, lastEventId, signal) {
    const run = this.runs.get(runId);
    if (!run) return json(404, { error: '無法續傳：這次執行的事件已不在記憶體' });
    const after = lastEventId === undefined ? 0 : Number(lastEventId);
    if (!/^\d+$/.test(lastEventId ?? '0') || after > run.events.length) return json(409, { error: `無法續傳：${lastEventId}` });
    let controller;
    const stream = new ReadableStream({ start: c => {
      controller = c;
      for (const e of run.events.slice(after)) c.enqueue(sse(e.id, e.type, e.data));
      if (run.done) { c.enqueue(encoder.encode('event: end\ndata: {}\n\n')); c.close(); } else run.streams.add(c);
    } });
    signal?.addEventListener('abort', () => run.streams.delete(controller));
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }

  #result(runId, callId, body) {
    const call = this.runs.get(runId)?.calls.get(callId), run = this.runs.get(runId);
    if (!call) return json(404, { error: '找不到這個呼叫', status: 'unknown' });
    if (this.faults.resultStatus) return json(this.faults.resultStatus, { error: `HTTP ${this.faults.resultStatus}` });
    if (call.state === 'accepted') return JSON.stringify(call.body) === JSON.stringify(body)
      ? json(200, { run_id: runId, call_id: callId, status: 'accepted' }) : json(409, { error: '內容不同', status: 'conflict' });
    if (run.done) return json(409, { error: '已逾時或執行已結束', status: 'expired' });
    // ToolRelay（P2-5）：結果版號等於呼叫帶來的版號，成功的寫入可以是加一
    const revision = body.result_revision - run.context.draft_revision;
    if (JSON.stringify(body.context) !== JSON.stringify(run.context) || !(revision === 0 || (revision === 1 && body.ok))) {
      return json(409, { error: '上下文不符', status: 'conflict' });
    }
    Object.assign(call, { state: 'accepted', body });
    this.taken.push({ runId, callId, body });
    if (this.faults.loseReceipt) { this.faults.loseReceipt -= 1; throw new TypeError('收據遺失'); }
    return json(200, { run_id: runId, call_id: callId, status: 'accepted' });
  }

  emit(runId, type, data = {}) {
    const run = this.runs.get(runId), id = run.events.length + 1;
    run.events.push({ id, type, data });
    for (const c of run.streams) c.enqueue(sse(id, type, data));
    return id;
  }
  call(runId, over = {}) {
    const run = this.runs.get(runId), id = `call-${run.events.length + 1}`;
    run.calls.set(id, { state: 'pending' });
    this.emit(runId, 'tool_call', { id, name: 'get_layout', arguments: {}, run_id: runId, context: run.context, expires_at: later(), ...over });
    return id;
  }
  finish(runId, status = 'done') {
    const run = this.runs.get(runId);
    this.emit(runId, 'run_done', { status });
    run.done = true;
    for (const c of run.streams) { c.enqueue(encoder.encode('event: end\ndata: {}\n\n')); c.close(); }
    run.streams.clear();
  }
  drop(runId) {
    const run = this.runs.get(runId);
    for (const c of run.streams) c.error(new TypeError('斷線'));
    run.streams.clear();
  }
  connected = runId => this.runs.get(runId).streams.size > 0;
  eventRequests = runId => this.requests.filter(r => r.method === 'GET' && r.path === `/runs/${runId}/events`);
  resultPosts = (runId, callId) => this.requests.filter(r => r.path === `/runs/${runId}/tool-results/${callId}`);
}

async function until(check, what = String(check)) {
  for (let i = 0; i < 500; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  assert.fail(`等不到：${what}`);
}


function setup(t, over = {}) {
  const fake = new FakeHermes(), layout = restoreFactoryLayout(), resources = defaultResources();
  let reads = 0;
  // 草稿的布局每被工具讀一次算一次：證明同一個呼叫只執行一次
  const order = (id, revision = 0) => ({ id: `draft-${id}`, revision, orderId: id, resources,
    get layout() { reads += 1; return layout; } });
  const world = { fake, order, draft: order('SO-001'), reads: () => reads };
  world.session = createHermesSession({
    storage: new MemoryStorage(), fetch: fake.fetch, wait: () => new Promise(resolve => setTimeout(resolve, 0)),
    draft: () => world.draft, commit: () => assert.fail('唯讀工具不寫草稿'), ...over,
  });
  t.after(() => world.session.close());
  return world;
}

// 送一則訊息，等到 session 拿到 run_id 並接上串流
async function ask(world, text) {
  const { session, fake } = world;
  assert.equal(session.send(text), session.state.outbox.id);
  await until(() => session.state.run?.request && !session.state.outbox && fake.connected(session.state.run.id), `${text} 接上串流`);
  return session.state.run.id;
}

const turnOf = (session, runId) => session.state.turns.find(t => t.runId === runId);
const cardOf = (session, runId, callId) => turnOf(session, runId).parts.find(p => p.callId === callId);

test('three orders in one tab make three runs, each answered with its own layout and none taking another order\'s call', async t => {
  const world = setup(t), { session, fake } = world;
  fake.faults.loseMessageResponse = 1; // SO-001 的 202 在路上遺失，session 用同一個 ID 重送
  await session.start();
  const runs = [];
  for (const id of ['SO-001', 'SO-002', 'SO-003']) {
    world.draft = world.order(id);
    const runId = await ask(world, `規劃 ${id}`);
    assert.equal(session.state.run.context.order_id, id);
    fake.emit(runId, 'run_start');
    fake.emit(runId, 'started');
    if (runs.length) { // 舊單的呼叫混進這條串流：不執行、不送出
      const previous = runs.at(-1), before = fake.requests.length;
      const stale = fake.call(runId, { run_id: previous, context: fake.runs.get(previous).context });
      await until(() => cardOf(session, runId, stale)?.status === 'stale');
      assert.equal(fake.requests.length, before);
      assert.equal(fake.connected(runs.at(-1)), false); // 舊單的串流已關
    }
    const callId = fake.call(runId); // 每單的呼叫 ID 都從同一個編號開始，靠 run_id 分開
    await until(() => cardOf(session, runId, callId)?.status === 'sent');
    const { body } = fake.taken.at(-1);
    assert.deepEqual([body.ok, body.context.order_id, body.context.draft_id, body.data.modules.length], [true, id, `draft-${id}`, 46]);
    if (id === 'SO-002') { // 同單規劃途中手動改版：舊版號的呼叫不讀布局，回錯誤要 Hermes 重新規劃
      world.draft = world.order(id, 1);
      const edited = fake.call(runId);
      await until(() => cardOf(session, runId, edited)?.status === 'sent');
      assert.equal(fake.taken.at(-1).body.ok, false);
      assert.match(fake.taken.at(-1).body.text, /0 → 1.*重新規劃/);
    }
    fake.emit(runId, 'text', { text: `${id} 規劃好了` });
    fake.finish(runId);
    await until(() => !session.active());
    runs.push(runId);
  }
  assert.equal(fake.runs.size, 3);
  const messages = fake.requests.filter(r => r.path.endsWith('/messages'));
  assert.equal(messages.length, 4);
  assert.equal(messages[0].body.client_request_id, messages[1].body.client_request_id);
  assert.equal(new Set(messages.map(m => m.body.client_request_id)).size, 3);
  assert.equal(world.reads(), 3); // 改版的那次沒有讀
  assert.deepEqual(session.state.turns.filter(t => t.runId).map(t => t.parts.at(-1).text), ['SO-001', 'SO-002', 'SO-003'].map(id => `${id} 規劃好了`));
});

test('dropping while queued, right after a tool call and before a receipt resumes from Last-Event-ID and runs the tool once', async t => {
  const world = setup(t), { session, fake } = world;
  await session.start();
  const runId = await ask(world, '場上有幾台模組');
  fake.emit(runId, 'run_start');
  fake.emit(runId, 'queued', { ahead: 1 });
  await until(() => session.state.run.phase === 'queued');
  fake.drop(runId); // 排隊時斷線
  await until(() => fake.connected(runId));
  fake.emit(runId, 'started');
  fake.faults.loseReceipt = 1; // 結果送到了，收據在路上遺失
  const callId = fake.call(runId);
  await until(() => fake.taken.length === 1 && session.state.run.cursor === 4);
  assert.equal(cardOf(session, runId, callId).status, 'sending');
  fake.drop(runId); // 收到工具事件、收據還沒回來時斷線
  await until(() => cardOf(session, runId, callId).status === 'sent', '重連後補送拿到收據');
  fake.emit(runId, 'tool_result', { call_id: callId, is_error: false, text: '場上 46 個模組' });
  fake.emit(runId, 'text', { text: '場上有 46 個模組。' });
  await until(() => session.state.run.cursor === 6);
  fake.drop(runId);
  await until(() => fake.connected(runId));
  fake.finish(runId);
  await until(() => !session.active());

  assert.deepEqual(fake.eventRequests(runId).map(r => r.headers['Last-Event-ID']), [undefined, '2', '4', '6']);
  assert.equal(world.reads(), 1);
  assert.equal(fake.taken.length, 1);
  assert.equal(fake.resultPosts(runId, callId).length, 2); // 補送一次，伺服器回原收據
  assert.deepEqual(turnOf(session, runId).parts.map(p => p.type === 'text' ? p.text : p.status), ['done', '場上有 46 個模組。']);
  assert.equal(session.state.run.phase, 'done');
});

test('stop, timeout, a lost cursor, a reused request id and a refused result each end plainly and leave the draft alone', async t => {
  const world = setup(t, { newId: () => 'req-same' }), { session, fake } = world;
  const draftBefore = world.draft;
  await session.start();

  // 逾時：到期的呼叫不執行、不送
  let runId = await ask(world, '第一題');
  const firstRun = runId;
  fake.emit(runId, 'started');
  const expired = fake.call(runId, { expires_at: new Date(Date.now() - 1).toISOString() });
  await until(() => cardOf(session, runId, expired)?.status === 'expired');
  // 伺服器拒收（例如 413）：標成拒收，重連也不再送
  fake.faults.resultStatus = 413;
  const refused = fake.call(runId);
  await until(() => cardOf(session, runId, refused)?.status === 'rejected');
  fake.faults.resultStatus = null;
  fake.drop(runId);
  await until(() => fake.connected(runId));
  assert.deepEqual([fake.resultPosts(runId, expired).length, fake.resultPosts(runId, refused).length], [0, 1]);
  fake.finish(runId);
  await until(() => !session.active());

  // 同一個 client_request_id 換了內容：409，留在送出失敗，不開新執行
  assert.ok(session.send('換一題'));
  await until(() => session.state.outbox?.failed);
  assert.match(session.state.outbox.failed, /內容不同/);
  assert.equal(fake.runs.size, 1);

  // 停止：只送 stop，停止中收到的呼叫不執行
  fake.sends.clear();
  runId = await ask(world, '第三題');
  fake.emit(runId, 'started');
  await until(() => session.state.run.phase === 'running');
  await session.stop();
  const late = fake.call(runId);
  await until(() => cardOf(session, runId, late)?.status === 'stopped');
  fake.finish(runId, 'stopped');
  await until(() => session.state.run.phase === 'stopped');
  assert.deepEqual(fake.requests.filter(r => r.method === 'POST' && r.path.startsWith('/runs/')).map(r => r.path), [
    `/runs/${firstRun}/tool-results/${refused}`, `/runs/${runId}/stop`]);

  // 游標失效：停在 lost，不自動重送新任務
  fake.sends.clear();
  runId = await ask(world, '第四題');
  fake.emit(runId, 'started');
  await until(() => session.state.run.cursor === 1);
  const posts = fake.requests.filter(r => r.method === 'POST').length;
  fake.runs.get(runId).events.length = 0; // 伺服器的事件歷史沒了
  fake.drop(runId);
  await until(() => session.state.run.phase === 'lost');
  assert.match(turnOf(session, runId).error, /無法續傳/);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(fake.requests.filter(r => r.method === 'POST').length, posts);

  assert.equal(world.reads(), 1); // 只有被拒收的那次讀了布局
  assert.equal(world.draft, draftBefore);
});

test('production events keep their own state while Hermes queues, drops or stops, and stopping sends no production command', async t => {
  const world = setup(t), { session, fake } = world;
  const op = { id: 'P03-ROUGH-01', piece: 'P03', step: 'ROUGH', index: 1, station: 'CNC-L01', start: 10, end: 20 };
  const batch = { id: 'prod-002', orderId: 'SO-002', revisions: [{ revision: 1, operations: [op], durationTicks: 30 }] };
  const event = (seq, type, over = {}) => ({ ...makeEvent(batch, seq, type, { sim_tick: 10, operation_id: op.id, station: op.station, attempt: 1, result: 'match' }), ...over });
  await session.start();
  const runId = await ask(world, '規劃 SO-003');
  fake.emit(runId, 'queued', { ahead: 1 });
  await until(() => session.state.run.phase === 'queued');
  fake.drop(runId); // Hermes 排隊中又斷線，生產回應照常進來

  const events = [
    event(1, 'production.started', { operation_id: undefined, sim_tick: 0 }),
    event(2, 'recognition.completed'),
    event(2, 'recognition.completed', { order_id: 'SO-001', production_run_id: 'prod-001' }), // 前批 P03 的辨識
    event(3, 'mes.track_in'),
    event(3, 'mes.track_in'), // 同次報工重送
    event(4, 'mes.track_out', { production_run_id: 'prod-001' }), // 前批延遲的報工
    event(4, 'mes.track_out', { schedule_revision: 0 }), // 舊版排程
  ];
  const progress = foldRun(batch, events);
  assert.deepEqual(progress.ignored, { duplicate: 1, other_batch: 2, other_revision: 1 });
  assert.equal(progress.operations[op.id].recognitions.length, 1);
  assert.equal(progress.operations[op.id].trackIn, true);
  assert.equal(progress.operations[op.id].trackOut, false);
  assert.equal(progress.fault, null);

  await until(() => fake.connected(runId));
  await session.stop();
  fake.finish(runId, 'stopped');
  await until(() => !session.active());
  assert.deepEqual(fake.requests.filter(r => r.method !== 'GET').map(r => `${r.method} ${r.path}`),
    ['POST /conversations', `POST /conversations/conv-1/messages`, `POST /runs/${runId}/stop`]);
  assert.deepEqual(foldRun(batch, events), progress);
});

test('the plan timeline keeps its start through reconnects and a second tool call', async t => {
  let now = 0;
  const settled = [];
  const world = setup(t, { clock: () => now, onSettled: e => settled.push(e) }), { session, fake } = world;
  await session.start();
  const runId = await ask(world, '規劃 SO-001'); // 送出在 0
  const request = session.state.run.request;
  now = 500; fake.emit(runId, 'queued', { ahead: 2 });
  await until(() => session.state.run.cursor === 1);
  now = 700; fake.drop(runId);
  await until(() => fake.connected(runId));
  now = 1000; fake.emit(runId, 'queued', { ahead: 1 }); // 順位往前，排隊仍從 500 算
  now = 1500; fake.emit(runId, 'started');
  await until(() => session.state.run.cursor === 3);
  now = 2000; const first = fake.call(runId); // 收到與送達都在 2000
  await until(() => cardOf(session, runId, first)?.status === 'sent');
  now = 3000; fake.faults.loseReceipt = 1;
  const second = fake.call(runId);
  await until(() => fake.taken.length === 2 && session.state.run.cursor === 5);
  now = 4000; fake.drop(runId); // 重連後補送，4000 拿到收據
  await until(() => cardOf(session, runId, second)?.status === 'sent');
  now = 5000; fake.finish(runId);
  await until(() => !session.active());
  assert.deepEqual(settled, [{ request, phase: 'done', error: undefined }]); // 斷線兩次也只通知一次
  assert.deepEqual(session.outcome(request), { request, phase: 'done', error: undefined });
  now = 6200; session.markReady(request); // 改動動畫播完、方案可確認
  now = 7000; session.markReady(request);

  assert.deepEqual(planTimes(session.state.timeline, request), {
    start: 1500, queued: 1000, done: 5000, plan: 6200,
    tools: [{ call: first, received: 2000, round: 0 }, { call: second, received: 3000, round: 1000 }],
  });
});

// CR-07：Hermes 寫入草稿、結果已送回，草稿卻沒存下來（localStorage 寫入失敗），重新整理後讀回較舊的版號
async function wroteThenReload(t, { finish, savedRevision }) {
  const storage = new MemoryStorage();
  const world = setup(t, { storage, commit: () => { world.draft = world.order('SO-001', 1); } });
  const { session, fake } = world;
  await session.start();
  const runId = await ask(world, '退回線割');
  const callId = fake.call(runId, { name: 'remove_module', arguments: { ids: ['WIRE-01'] } });
  await until(() => cardOf(session, runId, callId)?.status === 'sent', '寫入結果送達');
  assert.equal(fake.taken[0].body.result_revision, 1);
  if (finish) { fake.finish(runId); await until(() => !session.active()); }
  session.close();
  const reloaded = { ...world, draft: world.order('SO-001', savedRevision) };
  reloaded.session = createHermesSession({ storage, fetch: fake.fetch, wait: () => new Promise(r => setTimeout(r, 0)),
    draft: () => reloaded.draft, commit: () => assert.fail('不能再寫') });
  t.after(() => reloaded.session.close());
  return { session: reloaded.session, fake, runId, request: session.state.run.request };
}

test('CR-07: a finished plan whose draft write was not saved is not reused; the reload says to plan again', async t => {
  const { session, request } = await wroteThenReload(t, { finish: true, savedRevision: 0 });
  assert.equal(session.state.run.phase, 'lost');
  assert.deepEqual(session.outcome(request), { request, phase: 'lost',
    error: '草稿沒有存下來：Hermes 改到 r1，重新整理後草稿是 r0，請重新規劃' });
});

test('CR-07: a running plan whose draft write was lost is stopped instead of followed', async t => {
  const { session, fake, runId } = await wroteThenReload(t, { finish: false, savedRevision: 0 });
  assert.equal(session.active(), false);
  const before = fake.eventRequests(runId).length;
  await session.start();
  await until(() => fake.requests.some(r => r.method === 'POST' && r.path === `/runs/${runId}/stop`), '通知伺服器停止');
  assert.equal(fake.eventRequests(runId).length, before, '不再接回串流');
});

test('CR-07: when the draft write was saved, the reload keeps the plan', async t => {
  const { session, request } = await wroteThenReload(t, { finish: true, savedRevision: 1 });
  assert.deepEqual(session.outcome(request), { request, phase: 'done', error: undefined });
});

test('P5-4: an analysis run carries its fixed target, runs no tool itself and posts no tool result; planning leaves query tools to the Agent', async t => {
  const world = setup(t), { session, fake } = world;
  await session.start();
  const target = { source: 'mac', run_uid: 'a204b988-8de6-4795-a115-44fa108da70e', production_run_id: 'prod-20261220-011',
    order_id: 'SO-002', schedule_revision: 1, local_seq: 61, focus_seq: 29, event_id: 'prod-20261220-011:P03-CMM-03:recognition:1',
    operation_id: 'P03-CMM-03', piece: 'P03' };
  const replica = { state: 'behind', synced_seq: 40, behind_by: 21 };
  const request = session.send('請分析第 29 筆', { production: target, replica });
  assert.equal(session.send('請分析第 29 筆', { production: target, replica }), null, '雙擊只送一次');
  await until(() => session.state.run && fake.connected(session.state.run.id), '分析接上串流');
  const runId = session.state.run.id, posted = fake.requests.filter(r => r.path.endsWith('/messages'));
  assert.equal(posted.length, 1);
  assert.equal(posted[0].body.client_request_id, request);
  assert.deepEqual(posted[0].body.context, { order_id: 'SO-001', recipe_version: posted[0].body.context.recipe_version,
    draft_id: 'draft-SO-001', draft_revision: 0, mode: 'production_analysis', production: target });
  assert.deepEqual(turnOf(session, runId) && session.state.turns.at(-2).analysis, { target, replica }, '回合帶目標與送出前的副本狀態');

  world.draft = world.order('SO-002', 3); // 分析期間換單：不影響這次的目標，也不讀草稿
  fake.emit(runId, 'started');
  fake.emit(runId, 'tool_call', { id: 'q1', name: 'get_workpiece_trace', arguments: { production_run_id: target.production_run_id, piece: 'P03' } });
  const place = fake.call(runId, { name: 'place_machines', arguments: { machines: [] } }); // 分析工作的配置呼叫：帶 ticket 也不執行
  await until(() => cardOf(session, runId, place)?.status === 'refused', '配置呼叫被前端拒絕');
  assert.equal(cardOf(session, runId, 'q1').status, 'querying');
  fake.emit(runId, 'tool_result', { call_id: 'q1', is_error: false, text: '來源 mac · prod-20261220-011 · 副本至少落後 21 筆\nP03 履歷…' });
  fake.emit(runId, 'text', { text: 'P03 在 CMM-01 讀到 P04。' });
  fake.finish(runId);
  await until(() => !session.active(), '分析結束');
  assert.deepEqual([cardOf(session, runId, 'q1').status, cardOf(session, runId, 'q1').note], ['done', '來源 mac · prod-20261220-011 · 副本至少落後 21 筆']);
  assert.equal(world.reads(), 0, '沒有讀草稿布局');
  assert.equal(fake.requests.filter(r => r.path.includes('/tool-results/')).length, 0, '前端不送任何工具結果');

  const planning = await ask(world, '場上有幾台模組？');
  assert.equal(fake.requests.filter(r => r.path.endsWith('/messages')).at(-1).body.context.mode, undefined, '規劃維持原本的上下文');
  fake.emit(planning, 'tool_call', { id: 'q2', name: 'list_exceptions', arguments: {} });
  await until(() => cardOf(session, planning, 'q2')?.status === 'querying');
  fake.emit(planning, 'tool_result', { call_id: 'q2', is_error: true, text: '履歷查詢要從唯讀分析入口問' });
  fake.finish(planning);
  await until(() => !session.active());
  assert.equal(cardOf(session, planning, 'q2').status, 'error');
  assert.equal(fake.requests.filter(r => r.path.includes('/tool-results/')).length, 0);
});
