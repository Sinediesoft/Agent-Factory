// P5-3：Mac 的履歷副本同步服務（計畫 3.3～3.4、T02、T04、T06～T09、T16 的發送端）。
// 批次帳是真的（tests/production-harness.js 跑整批到 SQLite 檔），Agent 是 tests/fake-agent.js，
// 走真的 HTTP 與簽章。每個測試複製一份基準帳，互不影響。
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MockMes } from '../services/mes/mock-mes.js';
import { ProductionLedger } from '../services/production/store.js';
import { SyncStore } from '../services/production/sync-store.js';
import { buildRequests, legacyRunUid } from '../src/hermes-projection.js';
import { createHermesSync, destinationId, httpTransport, syncConfig, TransportError } from '../src/hermes-sync.js';
import { makeEvent, operationsOf } from '../src/production-run.js';
import { productionRoutes } from '../src/production-server.js';
import { fakeAgent } from './fake-agent.js';
import { ended, frames, input, setup, simOf } from './production-harness.js';

const FAST = { coalesceMs: 20, backoffS: [0.02, 0.04, 0.08], requestTimeoutMs: 400, progressReportS: 0.05,
  reconcileIntervalS: 300, waitMs: 3000 };
const dir = mkdtempSync(join(tmpdir(), 'hermes-sync-'));
const BASE = join(dir, 'base.sqlite');
let A, B; // A：SO-002 錯件隔離（有第 2 版），B：SO-001 正常（> 100 筆，至少兩段）

// 基準帳：先把來源 mac 的納入界線設在 0，兩批都算納入
before(async () => {
  const cleanups = [];
  const env = await setup({ after: fn => cleanups.push(fn) }, { path: BASE });
  const scope = new SyncStore({ path: BASE });
  scope.ensureScope('mac');
  scope.close();
  const ops = operationsOf(simOf('SO-002')), op = ops.find(o => o.piece === 'P03' && o.index === 3);
  const drive = async (orderId, scenario, onStop) => {
    const d = env.driver(() => {});
    await d.create(input(orderId, { seed: 1, ...scenario }));
    await d.start();
    for (;;) {
      await frames(d, env.fake, { until: ended(d) });
      if (d.status() !== 'stopped') break;
      await onStop(d);
    }
    return { id: d.batch.run.id, uid: env.ledger.identity(d.batch.run.id).run_uid };
  };
  A = await drive('SO-002', { name: 'swap', inject: [{ kind: 'swap', at: { piece: 'P03', step: op.step }, actual_piece: 'P05' }] },
    async d => { await d.isolate('測試'); await d.resume('測試'); });
  B = await drive('SO-001', { name: 'normal', inject: [] });
  for (const fn of cleanups.reverse()) await fn();
});
after(() => rmSync(dir, { recursive: true, force: true }));

let copies = 0;
function copy() {
  const path = join(dir, `copy-${++copies}.sqlite`);
  copyFileSync(BASE, path);
  return path;
}

// 同步服務一套：store、假 Agent 或給定的 Agent、服務本身。wrap 可以包住 transport。stop() 可重複呼叫
async function rig(t, { path = copy(), source = 'mac', settings = {}, agent, agentOptions, wrap = x => x } = {}) {
  agent ??= await fakeAgent(agentOptions);
  const store = new SyncStore({ path });
  const destination = destinationId(agent.url);
  const sync = createHermesSync({ store, source, destination, settings: { ...FAST, ...settings },
    transport: wrap(httpTransport({ url: agent.url, secret: agent.secret, timeoutMs: settings.requestTimeoutMs ?? FAST.requestTimeoutMs })) });
  let closed = false;
  const stop = async () => { if (closed) return; closed = true; await sync.stop(); store.close(); };
  t.after(async () => { await stop(); await agent.close(); });
  return { agent, store, sync, path, source, destination, stop };
}

// 用同一個檔開批次帳（生產端），建一批並寫兩筆：派工確認、開始生產
async function production(t, path) {
  const mes = new MockMes({ timeoutMs: 60 });
  const ledger = new ProductionLedger({ path, mes });
  t.after(() => { ledger.close(); mes.close(); });
  const live = async (orderId = 'SO-002') => {
    const { run } = ledger.createRun(input(orderId));
    await ledger.callMes(run.id, 'publish_schedule');
    const { state } = ledger.getRun(run.id);
    ledger.appendEvent(run.id, makeEvent(run, state.seq + 1, 'production.started', { sim_tick: 0 }));
    return { id: run.id, uid: ledger.identity(run.id).run_uid };
  };
  return { ledger, live };
}

async function until(cond, { timeout = 5000, what = '條件' } = {}) {
  const start = Date.now();
  while (!(await cond())) {
    if (Date.now() - start > timeout) throw new Error(`等不到${what}`);
    await new Promise(r => setTimeout(r, 10));
  }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

// 本機帳投影後應有的事件（副本要逐筆相同）
function expected(path, id, source, uid) {
  const store = new SyncStore({ path });
  try {
    const { run, events } = store.slice(id, 1);
    return buildRequests({ source, runUid: uid, run, events }).flatMap(r => r.events);
  } finally { store.close(); }
}
const caughtUp = (r, batch) => () => r.sync.status(batch.id).state === 'caught_up';
// 還原到較早的備份：A 只剩前 30 筆（內容相同），B 只剩前 60 筆且第 10 筆不同；游標也一起還原成較早的狀態
function restoreEarlier(path, batches = [A, B]) {
  const raw = new DatabaseSync(path);
  for (const batch of batches) {
    raw.prepare('delete from events where production_run_id = ? and seq > ?').run(batch.id, batch === A ? 30 : 60);
    raw.prepare('delete from hermes_sync where run_uid = ?').run(batch.uid);
  }
  if (batches.includes(B)) {
    const row = raw.prepare('select body from events where production_run_id = ? and seq = 10').get(B.id);
    raw.prepare('update events set body = ? where production_run_id = ? and seq = 10')
      .run(JSON.stringify({ ...JSON.parse(row.body), sim_tick: JSON.parse(row.body).sim_tick + 1 }), B.id);
  }
  raw.close();
}
const eventPosts = (agent, uid) => agent.requests.filter(q => q.path === '/factory/events' && (!uid || q.run_uid === uid));

test('syncConfig is off by default and needs a URL, a secret and a valid source when on', () => {
  assert.deepEqual([syncConfig({}).ok, syncConfig({}).problem], [false, 'disabled']);
  assert.match(syncConfig({ HERMES_FACTORY_SYNC_ENABLED: 'true' }).problem, /未設定/);
  const env = { HERMES_FACTORY_SYNC_ENABLED: 'true', HERMES_FACTORY_URL: 'HTTPS://Mail-Agent.Example:443/', HERMES_FACTORY_SECRET: 's' };
  assert.match(syncConfig({ ...env, HERMES_FACTORY_SOURCE: 'Mac' }).problem, /不合格/);
  const ok = syncConfig(env);
  assert.deepEqual([ok.ok, ok.source, ok.destination, ok.history], [true, 'mac', 'https://mail-agent.example', false]);
  assert.equal(destinationId('http://127.0.0.1:8080/base//'), 'http://127.0.0.1:8080/base');
});

test('pushes every committed event of an included batch as contiguous, schema-valid segments and reports caught up', async t => {
  const r = await rig(t);
  r.sync.start();
  await until(() => caughtUp(r, A)() && caughtUp(r, B)(), { what: '兩批追上' });
  for (const batch of [A, B]) assert.deepEqual(r.agent.events('mac', batch.uid), expected(r.path, batch.id, 'mac', batch.uid));
  assert.ok(r.agent.requests.every(q => q.status === 200), '每段都通過 schema 與簽章');
  const segs = eventPosts(r.agent, B.uid);
  assert.ok(segs.length >= 2 && segs.every(q => q.count <= 100 && q.bytes <= 65536));
  assert.equal(r.agent.run('mac', A.uid).revisions.length, 2, '隔離的第 2 版跟它的改排一起送');
  const status = r.sync.status(A.id);
  assert.deepEqual([status.state, status.behind_by, status.synced_seq, status.local_seq, status.blocked],
    ['caught_up', null, status.local_seq, r.agent.events('mac', A.uid).length, null]);
  assert.ok(status.last_progress_at && status.last_contact_at);
});

test('T02: only batches created after the first enable are sent; a restart keeps the boundary and catches up', async t => {
  const path = copy();
  const r = await rig(t, { path, source: 'mac-new' });
  r.sync.start();
  await sleep(150);
  assert.equal(eventPosts(r.agent).length, 0, '啟用前的批次一筆都不上傳');
  assert.equal(r.sync.status(A.id).state, 'excluded');
  const { live } = await production(t, path);
  const fresh = await live();
  await until(caughtUp(r, fresh), { what: '新批追上' });
  assert.equal(r.agent.events('mac-new', fresh.uid).length, 2);
  const boundary = r.store.ensureScope('mac-new');

  // 停服務期間又進了一批，重啟後補送；界線不變
  await r.stop();
  const later = await live();
  const r2 = await rig(t, { path, source: 'mac-new', agent: r.agent });
  assert.deepEqual(r2.store.ensureScope('mac-new'), boundary);
  r2.sync.start();
  await until(caughtUp(r2, later), { what: '重啟後補送' });
  assert.equal(r.agent.events('mac-new', later.uid).length, 2);
  assert.equal(eventPosts(r.agent, A.uid).length, 0);
});

test('T02: a zero-event batch sends nothing and history batches need an explicit confirm, keeping or deriving their UID', async t => {
  const path = copy();
  // 模擬 P5 前建立的舊批次：沒有身分
  const raw = new DatabaseSync(path);
  raw.prepare('delete from run_identity where production_run_id = ?').run(B.id);
  raw.close();
  const r = await rig(t, { path, source: 'mac-hist' });
  const { ledger } = await production(t, path);
  r.sync.start();
  const { run: empty } = ledger.createRun(input('SO-002'));
  await sleep(100);
  assert.equal(eventPosts(r.agent).length, 0, '零事件不送');
  assert.deepEqual([r.sync.status(empty.id).state, r.sync.status(empty.id).local_seq], ['caught_up', 0]);

  const listed = r.store.history('mac-hist', [A.id, B.id, 'prod-19990101-001']);
  assert.deepEqual(listed.map(x => [x.id, x.ok, x.origin ?? x.reason]), [[A.id, true, 'new'], [B.id, true, 'legacy'], ['prod-19990101-001', false, 'not_found']]);
  assert.equal(listed[0].run_uid, A.uid, '已有 UID 的批次照用');
  await sleep(100);
  assert.equal(eventPosts(r.agent).length, 0, '只列出、不納入');

  const confirmed = r.store.history('mac-hist', [A.id, B.id], { confirm: true });
  const legacy = new SyncStore({ path }).slice(B.id, 1).run;
  assert.equal(confirmed[1].run_uid, legacyRunUid('mac-hist', legacy), '舊批次用可重現的 UUID v5');
  assert.equal(r.store.identity(B.id).run_uid, confirmed[1].run_uid, '配了就寫進身分表');
  const legacyB = { id: B.id, uid: confirmed[1].run_uid };
  await until(() => caughtUp(r, A)() && caughtUp(r, legacyB)(), { what: '歷史批次補送' });
  assert.deepEqual(r.agent.events('mac-hist', legacyB.uid), expected(path, B.id, 'mac-hist', legacyB.uid));
});

test('T08: timeouts, resets, 5xx and 429 back off and catch up without losing or duplicating events', async t => {
  const r = await rig(t);
  r.agent.faults.push({ path: '/factory/events', hang: true, times: 1 }, { path: '/factory/events', reset: true, times: 1 },
    { path: '/factory/events', reply: { status: 503, body: { error: 'unavailable', message: '維護中' } }, times: 2 },
    { path: '/factory/events', reply: { status: 429, body: { error: 'rate_limited', message: '慢一點' }, headers: { 'retry-after': '0' } }, times: 1 });
  r.sync.start();
  await until(() => caughtUp(r, A)() && caughtUp(r, B)(), { what: '故障解除後追上' });
  for (const batch of [A, B]) assert.deepEqual(r.agent.events('mac', batch.uid), expected(r.path, batch.id, 'mac', batch.uid));
  assert.deepEqual(r.agent.requests.filter(q => q.fault).map(q => q.fault), ['hang', 'reset', 503, 503, 429]);
});

test('T08: a conflict or invalid reply blocks only that batch, without hot retries, until it is resumed', async t => {
  const r = await rig(t);
  r.agent.faults.push({ path: '/factory/events', when: b => b?.run_uid === A.uid, times: 1,
    reply: { status: 409, body: { error: 'conflict', message: 'seq 5 與已存的事件不同', conflict: { kind: 'event', seq: 5 } } } });
  r.sync.start();
  await until(caughtUp(r, B), { what: 'B 照常追上' });
  await until(() => r.sync.status(A.id).state === 'conflict', { what: 'A 封鎖' });
  const blocked = r.sync.status(A.id);
  assert.match(blocked.blocked, /^conflict .*seq 5/);
  assert.equal(blocked.synced_seq, 0);
  const tries = eventPosts(r.agent, A.uid).length;
  await sleep(300);
  assert.equal(eventPosts(r.agent, A.uid).length, tries, '封鎖後不再送');

  r.store.unblock({ destination: r.destination, source: 'mac', uid: A.uid });
  r.sync.notify();
  await until(caughtUp(r, A), { what: '恢復後追上' });

  // 422：同樣只封鎖該批，留下欄位路徑
  const r2 = await rig(t);
  r2.agent.faults.push({ path: '/factory/events', when: b => b?.run_uid === B.uid, times: 1,
    reply: { status: 422, body: { error: 'invalid', message: '欄位超長', path: '$.events[3].note' } } });
  r2.sync.start();
  await until(() => caughtUp(r2, A)() && r2.sync.status(B.id).state === 'conflict', { what: '422 封鎖' });
  assert.match(r2.sync.status(B.id).blocked, /invalid \$\.events\[3\]\.note/);
});

test('T08: 401 pauses the whole connection without retry storms and resumes after a good reconcile', async t => {
  const r = await rig(t, { settings: { reconcileIntervalS: 0.3 } });
  const fault = { reply: { status: 401, body: { error: 'unauthorized', message: '簽章不符' } }, times: 1000 };
  r.agent.faults.push(fault);
  r.sync.start();
  await until(() => r.sync.status().paused, { what: '暫停' });
  const seen = r.agent.requests.length;
  await sleep(200);
  assert.ok(r.agent.requests.length - seen <= 1, `暫停期間 ${r.agent.requests.length - seen} 個請求`);
  assert.match(r.sync.status(A.id).error, /unauthorized/);
  fault.times = 0;
  await until(() => caughtUp(r, A)() && caughtUp(r, B)(), { what: '設定修好後追上' });
  assert.equal(r.sync.status().paused, null);
});

test('T08: a gap that reconciling cannot explain, or a 200 that does not move the cursor, backs off and says why', async t => {
  const r = await rig(t);
  const base = { source: 'mac', run_uid: A.uid, synced_seq: 0 };
  const stuck = { path: '/factory/events', when: b => b?.run_uid === A.uid, times: Infinity,
    reply: { status: 409, body: { error: 'gap', message: '遠端只到 0', ...base } } };
  r.agent.faults.push(stuck);
  r.sync.start();
  await until(caughtUp(r, B), { what: 'B 照常追上' });
  // 退避封頂 0.08 秒：400 ms 內最多十來次。沒退避的話是上百次
  const burst = async () => { const from = eventPosts(r.agent, A.uid).length; await sleep(400); return eventPosts(r.agent, A.uid).length - from; };
  const gaps = await burst();
  assert.ok(gaps >= 1 && gaps <= 12, `gap 送了 ${gaps} 次`);
  assert.match(r.sync.status(A.id).error, /^gap 遠端只到 0/);
  stuck.reply = { status: 200, body: { ...base, stored: 0, duplicate: 0, source_local_seq: 0, last_progress_at: null, last_contact_at: null, status: 'ready' } };
  const idle = await burst();
  assert.ok(idle >= 1 && idle <= 12, `沒前進的 200 送了 ${idle} 次`);
  assert.match(r.sync.status(A.id).error, /遠端仍回第 0 筆/);
  stuck.times = 0;
  await until(caughtUp(r, A), { what: '恢復後追上' });
  assert.equal(r.sync.status(A.id).error, null);
});

test('T08: an unexpected error in one batch backs off instead of spinning in the dev server process', async t => {
  let calls = 0;
  const r = await rig(t, { wrap: send => async (path, payload) => {
    if (path !== '/events' || payload.run_uid !== A.uid) return send(path, payload);
    if (++calls > 500) throw new TransportError('測試停損'); // 沒退避時會在微任務裡轉到這裡才停
    throw new TypeError('壞掉的事件');
  } });
  r.sync.start();
  await until(caughtUp(r, B), { what: 'B 照常追上' });
  await sleep(300);
  assert.ok(calls >= 1 && calls <= 12, `試了 ${calls} 次`);
  assert.match(r.sync.status(A.id).error, /內部錯誤（TypeError）/);
});

test('T08: when the local database refuses writes, sync stops sending, says why, and resumes once it can write', async t => {
  const r = await rig(t);
  r.sync.start(); // 租約這時已經拿到，之後才寫不進去
  const raw = new DatabaseSync(r.path), names = ['hermes_sync', 'hermes_lease'].flatMap(table => ['insert', 'update'].map(op => [table, op]));
  t.after(() => raw.close());
  for (const [table, op] of names) raw.exec(`create trigger ${table}_${op} before ${op} on ${table} begin select raise(abort, 'database or disk is full'); end`);
  await sleep(400);
  const sent = eventPosts(r.agent).length;
  assert.ok(sent >= 1 && sent <= 4, `400 ms 內送了 ${sent} 段`); // 沒停下來的話是上百段
  const status = r.sync.status(A.id);
  assert.deepEqual([status.state, status.synced_seq], ['behind', 0]);
  assert.match(status.error, /本機資料庫寫不進去：.*disk is full/);
  const asked = Date.now();
  assert.equal((await r.sync.sync(A.id, undefined, 2000)).state, 'behind');
  assert.ok(Date.now() - asked < 1000, `等不到的補送等了 ${Date.now() - asked} ms`);

  for (const [table, op] of names) raw.exec(`drop trigger ${table}_${op}`);
  await until(() => caughtUp(r, A)() && caughtUp(r, B)(), { what: '寫得進去後追上' });
  assert.equal(r.sync.status(A.id).error, null);
  for (const batch of [A, B]) assert.deepEqual(r.agent.events('mac', batch.uid), expected(r.path, batch.id, 'mac', batch.uid));
});

test('T04: a reply lost after the Agent stored the segment is resent once more and stored once', async t => {
  const r = await rig(t);
  r.agent.faults.push({ path: '/factory/events', drop: true, times: 2 });
  r.sync.start();
  await until(() => caughtUp(r, A)() && caughtUp(r, B)(), { what: '追上' });
  for (const batch of [A, B]) {
    const kept = r.agent.events('mac', batch.uid);
    assert.equal(new Set(kept.map(e => e.event_id)).size, kept.length, '每個事件只有一筆');
    assert.deepEqual(kept, expected(r.path, batch.id, 'mac', batch.uid));
  }
  assert.ok(r.agent.requests.some(q => q.status === 200 && q.body.from_seq <= r.agent.requests.find(x => x.fault === 'drop').from_seq
    && q !== r.agent.requests.find(x => x.fault === 'drop')), '同一段重送');
});

test('T07: a remote that lost part of a finished batch is refilled after a restart, and destinations keep separate cursors', async t => {
  const r = await rig(t);
  r.sync.start();
  await until(() => caughtUp(r, A)() && caughtUp(r, B)(), { what: '追上' });
  const full = r.agent.events('mac', B.uid).length;
  await r.stop();
  const wiped = Date.now();
  r.agent.wipe('mac', B.uid, 40);
  r.agent.wipe('mac', A.uid);

  const r2 = await rig(t, { path: r.path, agent: r.agent });
  r2.sync.start();
  await until(() => r.agent.events('mac', B.uid).length === full && caughtUp(r2, A)(), { what: '補齊' });
  for (const batch of [A, B]) assert.deepEqual(r.agent.events('mac', batch.uid), expected(r.path, batch.id, 'mac', batch.uid));
  const resent = eventPosts(r.agent, B.uid).filter(q => q.at >= wiped);
  assert.equal(resent[0].from_seq, 41, '從遠端缺口的下一筆補送');

  // 另一個目的端：游標獨立，從第 1 筆送；原目的端的游標不動
  const other = await rig(t, { path: r.path });
  other.sync.start();
  await until(() => caughtUp(other, A)() && caughtUp(other, B)(), { what: '新目的端追上' });
  assert.equal(other.agent.events('mac', B.uid).length, full);
  assert.equal(r2.sync.status(B.id).synced_seq, full);
});

test('T07: sync() reconciles before waiting, so a remote emptied since the last patrol is refilled, not called caught up', async t => {
  const r = await rig(t);
  r.sync.start();
  await until(() => caughtUp(r, A)() && caughtUp(r, B)(), { what: '追上' });
  r.agent.wipe('mac', A.uid);
  assert.equal((await r.sync.sync(A.id)).state, 'caught_up');
  assert.deepEqual(r.agent.events('mac', A.uid), expected(r.path, A.id, 'mac', A.uid));

  // 對帳掛住最多等 waitMs；連不上就不必等滿
  // 對帳沒做完就不能說已追上（遠端可能被還原或超前）
  r.agent.faults.push({ path: '/factory/events/status', hang: true, times: 1 });
  const hung = Date.now();
  assert.equal((await r.sync.sync(A.id, 5, 200)).state, 'unknown', '對帳掛住');
  assert.ok(Date.now() - hung >= 190 && Date.now() - hung < 390, `等了 ${Date.now() - hung} ms`);
  r.agent.release();
  r.agent.faults.push({ path: '/factory/events/status', reset: true, times: Infinity });
  const refused = Date.now();
  assert.equal((await r.sync.sync(A.id, 5, 2000)).state, 'unknown', '連不上');
  assert.ok(Date.now() - refused < 1000, `連不上等了 ${Date.now() - refused} ms`);
});

test('T07: after an outage every batch is reconciled again without waiting for the five-minute patrol', async t => {
  const path = copy();
  const { live } = await production(t, path);
  const r = await rig(t, { path });
  r.sync.start();
  await until(() => caughtUp(r, A)() && caughtUp(r, B)(), { what: '追上' });
  const outage = { reset: true, times: Infinity };
  r.agent.faults.push(outage);
  const fresh = await live();
  r.sync.notify();
  await until(() => r.sync.status(fresh.id).error, { what: '發現斷線' });
  r.agent.wipe('mac', A.uid); // 斷線期間遠端被還原，兩個已完成的批次不會再有新事件
  r.agent.wipe('mac', B.uid, 40);
  outage.times = 0;
  for (const batch of [A, B]) {
    const full = expected(r.path, batch.id, 'mac', batch.uid);
    await until(() => r.agent.events('mac', batch.uid).length === full.length, { what: '重連後補齊' });
    assert.deepEqual(r.agent.events('mac', batch.uid), full);
  }
});

test('T06: a ledger restored to an earlier point of the same batch is blocked instead of trusting the larger remote cursor', async t => {
  const r = await rig(t);
  r.sync.start();
  await until(() => caughtUp(r, A)() && caughtUp(r, B)(), { what: '追上' });
  await r.stop();
  const remoteA = r.agent.events('mac', A.uid).length;

  restoreEarlier(r.path);

  const r2 = await rig(t, { path: r.path, agent: r.agent });
  r2.sync.start();
  // 封鎖先寫「核對中」，核對完才換成結論：等兩批都有結論再比
  const decided = run => { const s = r2.sync.status(run.id); return s.state === 'conflict' && !s.blocked.endsWith('核對中'); };
  await until(() => decided(A) && decided(B), { what: '兩批都核對完並封鎖' });
  const [a, b] = [r2.sync.status(A.id), r2.sync.status(B.id)];
  assert.match(a.blocked, new RegExp(`remote_ahead 遠端 ${remoteA}.*本機 30，共同前綴一致`));
  assert.match(b.blocked, /remote_ahead .*本機 60，共同前綴不符：conflict/);
  assert.ok(a.synced_seq <= 30 && b.synced_seq <= 60, '不直接沿用遠端較大的確認值');
  assert.deepEqual([a.remote_ahead, b.remote_ahead], [true, true], '標記 remote_ahead，前綴一致也一樣');
  assert.equal(r.agent.events('mac', A.uid).length, remoteA, '遠端不被截斷或覆寫');

  // 還原後新建的批次拿新的 UID，即使代號跟遠端已有的批次相同也分得開
  const { live } = await production(t, r.path);
  const fresh = await live();
  assert.ok(![A.uid, B.uid].includes(fresh.uid));
  await until(caughtUp(r2, fresh), { what: '新批追上' });
  assert.equal(r2.sync.status(fresh.id).remote_ahead, false);

  // 人工解除封鎖不算核帳：遠端仍比本機新，下一次對帳再封鎖
  r2.store.unblock({ destination: r2.destination, source: 'mac', uid: A.uid });
  await r2.sync.sync(A.id);
  await until(() => r2.sync.status(A.id).remote_ahead, { what: '再封鎖' });
  assert.equal(r.agent.events('mac', A.uid).length, remoteA, '遠端仍不被截斷或覆寫');
});

// 核對整段前綴要好幾個請求：核對期間這批就要讀得到 remote_ahead，分析按鈕與自由提問才不會在這段空檔送出
test('T06: while the restored prefix is still being compared, the run already reads remote_ahead', async t => {
  const r = await rig(t);
  r.sync.start();
  await until(() => caughtUp(r, A)() && caughtUp(r, B)(), { what: '追上' });
  await r.stop();
  restoreEarlier(r.path);
  const hold = { path: '/factory/events', hang: true, times: Infinity, when: q => q.run_uid === A.uid };
  r.agent.faults.push(hold);
  const r2 = await rig(t, { path: r.path, agent: r.agent, settings: { requestTimeoutMs: 30000 } });
  const before = eventPosts(r.agent, A.uid).length;
  r2.sync.start();
  await until(() => eventPosts(r.agent, A.uid).length > before, { what: '開始核對 A' });
  const answer = await r2.sync.sync(A.id, undefined, 200);
  assert.equal(answer.remote_ahead, true, '核對中就標記');
  assert.equal(answer.state, 'conflict');
  assert.match(answer.blocked, /^remote_ahead .*本機 30，核對中$/);
  assert.deepEqual(r2.sync.status().remote_ahead_runs, [A.id], '總狀態列出遠端超前的批次');
  hold.times = 0;
  r.agent.release();
  await until(() => /共同前綴一致/.test(r2.sync.status(A.id).blocked ?? ''), { what: '核對完' });
  await until(() => r2.sync.status(B.id).remote_ahead, { what: 'B 也封鎖' });
  assert.deepEqual(r2.sync.status().remote_ahead_runs.toSorted(), [A.id, B.id].toSorted());
});

// remote_ahead 要人工核帳才解除：之後回來的錯誤（例如在途那一段的 409）不能把它換成別的原因
test('T06: a reply to a push already in flight does not replace the remote_ahead block with another reason', async t => {
  const r = await rig(t);
  r.sync.start();
  await until(() => caughtUp(r, A)() && caughtUp(r, B)(), { what: '追上' });
  await r.stop();
  restoreEarlier(r.path, [B]);
  // 第一次對帳看不到遠端的 B，推送就先出去並掛住；下一次巡檢才發現遠端超前
  r.agent.faults.push({ path: '/factory/events/status', reply: { status: 200, body: { runs: [] } }, times: 1 },
    { path: '/factory/events', hang: true, times: 1, when: q => q.run_uid === B.uid });
  let answered = 0;
  const r2 = await rig(t, { path: r.path, agent: r.agent, settings: { requestTimeoutMs: 30000 },
    wrap: send => async (path, payload) => { try { return await send(path, payload); } finally { answered++; } } });
  const before = eventPosts(r.agent, B.uid).length;
  r2.sync.start();
  await until(() => /^remote_ahead .*共同前綴不符/.test(r2.sync.status(B.id).blocked ?? ''), { what: '封鎖 B' });
  assert.ok(eventPosts(r.agent, B.uid).length > before + 1, '在途的那一段還掛著，核對另外送');
  const settled = answered;
  r.agent.release();
  await until(() => answered > settled, { what: '在途那一段回來' });
  await sleep(20);
  const b = r2.sync.status(B.id);
  assert.match(b.blocked, /^remote_ahead .*共同前綴不符/, `被換成：${b.blocked}`);
  assert.equal(b.remote_ahead, true);
});

// 私有服務的容器沒有 Vite 與 tools/：核帳後在容器裡列出與解除封鎖，且不能納入歷史批次（P7-5）
test('the private server lists and resumes blocked runs in its own volume and offers no history import', async t => {
  const data = mkdtempSync(join(tmpdir(), 'sync-admin-'));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const path = join(data, 'production.sqlite'), source = 'vps-p7-live-1', url = 'https://mail-agent.example.ts.net';
  copyFileSync(BASE, path);
  const store = new SyncStore({ path });
  store.ensureScope(source);
  const { live } = await production(t, path);
  const run = await live();
  store.block({ destination: destinationId(url), source, uid: run.uid, runId: run.id }, 'remote_ahead 遠端 9／來源 9 > 本機 2，共同前綴一致');
  const admin = (...args) => spawnSync(process.execPath, ['server/sync-admin.js', ...args], { encoding: 'utf8',
    env: { PATH: process.env.PATH, FACTORY_DATA: data, HERMES_FACTORY_URL: url, HERMES_FACTORY_SOURCE: source } });
  const badUrl = spawnSync(process.execPath, ['server/sync-admin.js', 'status'], { encoding: 'utf8',
    env: { PATH: process.env.PATH, FACTORY_DATA: data, HERMES_FACTORY_URL: 'mail-agent', HERMES_FACTORY_SOURCE: source } });
  assert.equal(badUrl.status, 1);
  // Node 22 另外印 SQLite 的 ExperimentalWarning：只比說明那一行
  assert.match(badUrl.stderr, /^HERMES_FACTORY_URL 不是有效的網址$/m, '說明原因');
  assert.doesNotMatch(badUrl.stderr, /^\s+at /m, '不丟出堆疊');

  const listed = admin('status');
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, new RegExp(`${run.id}  ${run.uid}  本機 2  副本 0  封鎖：remote_ahead`));
  const history = admin('history', run.id, '--confirm');
  assert.equal(history.status, 1);
  assert.match(history.stderr, /不納入歷史批次/);
  const resumed = admin('resume', run.id);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(store.runs(destinationId(url), source, run.id).blocked, null);
  assert.equal(admin('resume', run.id).status, 1, '沒有封鎖時不假裝解除');
  store.close();
});

test('T06: a 200 reply only confirms what was sent and compared, so a later mismatch is still caught', async t => {
  const r = await rig(t);
  r.sync.start();
  await until(() => caughtUp(r, A)(), { what: '追上' });
  await r.stop();
  // 本機的第 40 筆跟遠端不同、游標歸零，每段只送 10 筆：第一段的回覆說遠端已到最後一筆，不能直接採信
  const raw = new DatabaseSync(r.path);
  const row = raw.prepare('select body from events where production_run_id = ? and seq = 40').get(A.id);
  raw.prepare('update events set body = ? where production_run_id = ? and seq = 40')
    .run(JSON.stringify({ ...JSON.parse(row.body), sim_tick: JSON.parse(row.body).sim_tick + 1 }), A.id);
  raw.prepare('delete from hermes_sync').run();
  raw.close();
  const store = new SyncStore({ path: r.path });
  const sync = createHermesSync({ store, source: 'mac', destination: r.destination, settings: FAST, limits: { maxEvents: 10, targetBytes: 49152, maxBytes: 65536 },
    transport: httpTransport({ url: r.agent.url, secret: r.agent.secret }) });
  t.after(async () => { await sync.stop(); store.close(); });
  sync.start();
  await until(() => sync.status(A.id).state === 'conflict', { what: '第 40 筆衝突' });
  assert.match(sync.status(A.id).blocked, /^conflict .*seq 40/);
  assert.equal(sync.status(A.id).synced_seq, 30);
});

test('T06: a conflict left on the remote is compared again and cleared once the authoritative ledger is back', async t => {
  const r = await rig(t);
  r.sync.start();
  await until(() => caughtUp(r, A)() && caughtUp(r, B)(), { what: '追上' });
  await r.stop();
  const good = copy();
  copyFileSync(r.path, good);
  const remote = () => r.agent.run('mac', A.uid), kept = structuredClone(remote().events);
  const tamper = (path, reset) => {
    const raw = new DatabaseSync(path), row = raw.prepare('select body from events where production_run_id = ? and seq = 40').get(A.id);
    raw.prepare('update events set body = ? where production_run_id = ? and seq = 40')
      .run(JSON.stringify({ ...JSON.parse(row.body), sim_tick: JSON.parse(row.body).sim_tick + 1 }), A.id);
    if (reset) raw.prepare('delete from hermes_sync').run();
    raw.close();
  };

  // 內容走樣的帳送過一次：兩端都記下衝突
  tamper(r.path, true);
  const bad = await rig(t, { path: r.path, agent: r.agent });
  bad.sync.start();
  await until(() => bad.sync.status(A.id).state === 'conflict', { what: '衝突' });
  await bad.stop();
  assert.match(remote().conflict, /seq 40/);

  // 換回權威的帳：游標早就到底、不會再有新事件，仍要重新比對讓遠端解除。第一次比對遇到 503，下一輪再來
  r.agent.faults.push({ path: '/factory/events', when: b => b?.run_uid === A.uid, times: 1, reply: { status: 503, body: { error: 'unavailable', message: '維護中' } } });
  const back = await rig(t, { path: good, agent: r.agent });
  back.sync.start();
  await until(() => remote().conflict === null && back.sync.status(A.id).error === null, { what: '遠端解除衝突' });
  assert.equal(back.sync.status(A.id).state, 'caught_up');
  assert.deepEqual(remote().events, kept, '比對不改動遠端');
  await back.stop();

  // 遠端記著衝突、本機內容真的不同：封鎖並留下原因，不顯示已追上
  tamper(good, false);
  remote().conflict = 'event: seq 40 不符';
  const wrong = await rig(t, { path: good, agent: r.agent });
  wrong.sync.start();
  await until(() => wrong.sync.status(A.id).state === 'conflict', { what: '封鎖' });
  assert.match(wrong.sync.status(A.id).blocked, /^conflict .*seq 40/);
});

test('T09: a 413 shrinks the segment; one event over the limit blocks the batch and leaves the cursor', async t => {
  const r = await rig(t, { agentOptions: { maxBytes: 20000 } });
  r.sync.start();
  await until(() => caughtUp(r, A)() && caughtUp(r, B)(), { what: '縮段後追上' });
  assert.ok(r.agent.requests.some(q => q.status === 413));
  assert.deepEqual(r.agent.events('mac', B.uid), expected(r.path, B.id, 'mac', B.uid));

  const tiny = await rig(t, { agentOptions: { maxBytes: 600 } });
  tiny.sync.start();
  await until(() => tiny.sync.status(A.id).state === 'conflict', { what: '單筆超限封鎖' });
  const status = tiny.sync.status(A.id);
  assert.match(status.blocked, /^too_large \d+\/600 bytes seq 1/);
  assert.equal(status.synced_seq, 0);
});

test('at most two segments in flight and one per batch; the analysis target goes first and sync() waits at most waitMs', async t => {
  const path = copy();
  const { live } = await production(t, path);
  const extra = [];
  for (let i = 0; i < 4; i++) extra.push(await live());
  // 請求逾時要比整個測試長：掛住的兩段若先逾時，會讓出名額給分析目標
  const r = await rig(t, { path, settings: { requestTimeoutMs: 30000 } });
  r.agent.faults.push({ path: '/factory/events', hang: true, times: 2 });
  r.sync.start();
  await until(() => eventPosts(r.agent).length === 2, { what: '兩段在途' });
  await sleep(100);
  assert.equal(eventPosts(r.agent).length, 2, '上限 2');
  const target = extra.at(-1);
  const started = Date.now();
  const waited = await r.sync.sync(target.id, 2, 200);
  assert.ok(Date.now() - started >= 190 && Date.now() - started < 1000, `等了 ${Date.now() - started} ms`);
  assert.equal(waited.state, 'behind', '等不到就回目前狀態');
  // 等待中的分析目標排最前面；追上就提早回
  const pending = r.sync.sync(target.id, 2, 2000), asked = Date.now();
  await sleep(30);
  r.agent.release();
  assert.equal((await pending).state, 'caught_up');
  assert.ok(Date.now() - asked < 1500);
  const firstAfter = eventPosts(r.agent).slice(2, 4).map(q => q.run_uid);
  assert.ok(firstAfter.includes(target.uid), '分析目標優先');
  await until(() => [A, B, ...extra].every(b => caughtUp(r, b)()), { what: '全部追上', timeout: 8000 });
  assert.ok(r.agent.peak <= 2);
  assert.ok([...r.agent.perRunPeak.values()].every(n => n === 1), '每批一次一段');
});

test('T16: a hung Agent never delays the ledger, and stop() settles in-flight work and leaves no timers', async t => {
  const timers = () => process.getActiveResourcesInfo().filter(x => x === 'Timeout').length;
  const baseline = timers();
  const path = copy();
  const { ledger, live } = await production(t, path);
  const r = await rig(t, { path, settings: { requestTimeoutMs: 2000 } });
  r.agent.faults.push({ path: '/factory/events', hang: true, times: 1000 });
  r.sync.start();
  ledger.subscribe(() => r.sync.notify());
  await until(() => eventPosts(r.agent).length >= 1, { what: '請求掛住' });
  const t0 = performance.now();
  const fresh = await live();
  const { run, state } = ledger.getRun(fresh.id);
  const reply = ledger.appendEvent(fresh.id, makeEvent(run, state.seq + 1, 'production.terminated', { sim_tick: 0, reason: '測試' }));
  assert.ok(reply.ok, reply.code);
  assert.ok(performance.now() - t0 < 500, `入帳花了 ${performance.now() - t0} ms`);
  const stopping = r.stop();
  r.agent.release();
  await stopping;
  const count = r.agent.requests.length;
  await sleep(200);
  assert.equal(r.agent.requests.length, count, '關閉後沒有新請求');
  assert.ok(timers() <= baseline + 1, `殘留計時器 ${timers() - baseline}`);
});

test('notify() sends within the coalescing window even while events keep coming', async t => {
  const path = copy();
  const { ledger, live } = await production(t, path);
  const r = await rig(t, { path, settings: { coalesceMs: 300, progressReportS: 60 } });
  r.sync.start();
  await until(() => caughtUp(r, A)() && caughtUp(r, B)(), { what: '基準追上' });
  ledger.subscribe(() => r.sync.notify());
  // 事件每隔約 60 ms 來一次，最後一筆後還留 60 ms。若每次通知都重新計時（300 ms），要等全部進完才會送
  const before = eventPosts(r.agent).length;
  let streaming = true;
  const stream = (async () => { for (let i = 0; i < 8; i++) { await live(); await sleep(60); } streaming = false; })();
  await until(() => eventPosts(r.agent).length > before, { what: '第一段' });
  assert.equal(streaming, true, '事件還在進來時就要送出第一段');
  await stream;
});

test('the production routes report the copy status per batch and /production/sync waits for the target', async t => {
  const path = copy();
  const { ledger } = await production(t, path);
  const r = await rig(t, { path });
  r.sync.start();
  const routes = productionRoutes(ledger, r.sync);
  const call = async (method, url, body) => {
    let status, payload;
    const req = Object.assign((async function* () { if (body) yield Buffer.from(JSON.stringify(body)); })(), { method, url, headers: {} });
    const res = { writeHead: s => { status = s; }, end: text => { payload = JSON.parse(text); } };
    await routes(req, res, () => { status = 418; });
    return { status, body: payload };
  };
  const synced = await call('POST', '/production/sync', { production_run_id: A.id, target_seq: 5 });
  assert.equal(synced.status, 200);
  assert.ok(synced.body.hermes.synced_seq >= 5);
  const status = await call('GET', `/production/status?run=${A.id}`);
  assert.deepEqual([status.body.hermes.run_uid, status.body.hermes.included, status.body.adapter], [A.uid, true, 'mock']);
  assert.equal((await call('GET', '/production/status?run=prod-19990101-001')).status, 404);
  assert.equal((await call('POST', '/production/sync', { production_run_id: A.id, target_seq: -1 })).status, 400);
  assert.equal((await call('POST', '/production/sync', { production_run_id: A.id, run_uid: B.uid })).status, 409);
  const { run } = ledger.createRun(input('SO-002'));
  assert.equal((await call('GET', `/production/status?run=${run.id}`)).body.hermes.state, 'caught_up');
});
