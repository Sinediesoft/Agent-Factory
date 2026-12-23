// P8-1B：套用草稿的四步。真的 HTTP 批次帳與驅動端，只把伺服器的核對回覆壓住，在等待時改動畫面上的條件。
// 每個過期案例都只核對零寫入：不換正式布局、不建批、不派工。
import assert from 'node:assert/strict';
import test from 'node:test';
import { UNCHECKED, createPlanApply } from '../src/application/plan-apply.js';
import { sequenceId } from '../src/domain/event-ids.js';
import { editDraft, restorePlan, runLayout, switchOrder } from '../src/plan-state.js';
import { READ_ONLY, createRemoteProduction } from '../src/remote-production.js';
import { setup } from './production-harness.js';

const T0 = Date.parse('2026-12-23T01:00:00Z');

// app.js 的替身：草稿、情境、控制權與展示都是可以在等待時改的變數。api 的每個呼叫都記下來
async function world(t, { remote = false, offlineLedger = false } = {}) {
  const base = await setup(t);
  const { api, ledger } = base;
  const calls = [];
  const w = { ledger, calls, driver: base.driver, held: null, lose: 0, clock: T0, simulations: 0, commits: 0, scenario: 'baseline', lease: 7, showcase: null,
    plan: switchOrder(restorePlan(null, { newId: () => 'draft-1', now: new Date(T0) }), 'SO-002', { newId: () => 'draft-2' }) };
  w.api = { ...api,
    latest: () => { calls.push(['latest']); return offlineLedger ? Promise.resolve({ ok: false, code: 'offline', message: 'down' }) : api.latest(); },
    async verify(body) {
      calls.push(['verify', JSON.stringify(body)]);
      const reply = w.offline ? { status: 0, ok: false, code: 'offline', message: 'down' } : await api.verify(body);
      if (w.held) await w.held.promise;
      return reply;
    },
    // lose：伺服器收到並回覆了，但回覆沒送到（前幾次）
    async create(body) {
      calls.push(['create', JSON.stringify(body)]);
      const reply = await api.create(body);
      if (w.lose > 0) { w.lose--; return { status: 0, ok: false, code: 'offline', message: 'reply lost' }; }
      return reply;
    },
  };
  w.control = { held: true, current: { epoch: 7 }, observe() {} };
  w.production = remote ? createRemoteProduction({ api: w.api, control: w.control, pollMs: 60000 })
    : base.driver(() => {}, { api: w.api });
  await w.production.restore();
  w.live = runLayout(w.plan.applied.layout, w.plan.applied.orderId, w.plan.applied.resources);
  const host = {
    plan: () => w.plan,
    terms: () => ({ scenario: w.scenario, lease: w.lease }),
    get showcase() { return w.showcase; },
    commit(out) { w.plan = out.plan; w.live = out.result; w.commits++; },
    changed() {},
  };
  let ids = 0;
  w.flow = createPlanApply({ host, production: w.production, now: () => new Date(w.clock), newId: () => `approval-${++ids}`,
    simulate: (...args) => { w.simulations++; return runLayout(...args); } });
  // 下一次核對的回覆壓到 release() 才放
  w.hold = () => { let release; const promise = new Promise(r => { release = r; }); w.held = { promise }; return () => { w.held = null; release(); }; };
  w.sent = kind => calls.filter(c => c[0] === kind).map(c => JSON.parse(c[1]));
  w.dispatches = id => ledger.getRun(id).transactions.filter(x => x.method === 'publish_schedule');
  return w;
}
// 沒有任何寫入：帳上沒有批次、沒有待確認交易，畫面的正式布局沒換
function nothingWritten(w, applied) {
  assert.deepEqual([w.ledger.listRuns().length, w.ledger.status().pending, w.commits, w.sent('create').length], [0, 0, 0, 0]);
  assert.equal(w.plan.applied, applied);
}

test('one valid apply simulates once, verifies and submits the same request, and records appliedAt at commit time', async t => {
  const w = await world(t);
  const release = w.hold();
  const applying = w.flow.apply();
  assert.equal(w.flow.applying, true);
  w.clock = T0 + 5000; // 核對花了 5 秒
  release();
  const out = await applying;
  assert.equal(out.problems, undefined);
  assert.equal(w.plan.applied.orderId, 'SO-002');
  assert.equal(w.plan.applied.appliedAt, new Date(T0 + 5000).toISOString(), 'appliedAt 是提交的時間，不是準備的時間');
  const run = await w.flow.produce(w.live);
  assert.deepEqual(w.sent('create'), w.sent('verify'), '建批送的就是核對過的那一份');
  assert.equal(w.simulations, 1, '前端只試算一次');
  assert.deepEqual([w.ledger.listRuns().length, w.dispatches(run.id).length, w.dispatches(run.id)[0].state], [1, 1, 'confirmed']);
  assert.equal(run.approval.id, w.sent('verify')[0].approval.id);
});

// 三單展示：準備時收據有效，等待時過期（CR-04、CR-07 由 changeover.js 判斷，這裡只看提交前有沒有再問一次）
const receipt = () => ({ valid: true, state: { phase: 'confirm' },
  applyBlock() { return this.valid ? null : '三單展示：確認後草稿又改了，重新檢查後才能套用'; },
  applied: () => assert.fail('展示收據過期不能套用'), bound() {}, pause() {} });
// 每個案例：按下套用 → 伺服器核對通過但回覆還沒到 → 改動畫面條件 → 回覆到了
const STALE = [
  ['the draft is edited', w => { w.plan = editDraft(w.plan, { layout: w.plan.draft.layout }); }, /草稿改過了/],
  ['the scenario is switched', w => { w.scenario = 'swap'; }, /換了情境/],
  ['the control lease is taken over', w => { w.lease = 8; }, /控制權換過了/],
  ['the showcase receipt expires', w => { w.showcase.valid = false; }, /確認後草稿又改了/],
];
for (const [name, change, reason] of STALE) {
  test(`when ${name} while the server is verifying, nothing is applied, created or dispatched`, async t => {
    const w = await world(t), applied = w.plan.applied;
    w.showcase = receipt();
    const release = w.hold();
    const applying = w.flow.apply();
    change(w);
    release();
    const out = await applying;
    assert.match(out.problems[0], reason);
    assert.equal(out.retry, true, '按鈕留著可以再核對一次');
    nothingWritten(w, applied);
  });
}

test('a lease taken over by another tab makes a server-driven page read-only before anything is written', async t => {
  const w = await world(t, { remote: true }), applied = w.plan.applied;
  const release = w.hold();
  const applying = w.flow.apply();
  w.control.held = false; // 別的分頁按了接手控制
  release();
  const out = await applying;
  assert.equal(out.problems[0], READ_ONLY);
  nothingWritten(w, applied);
  assert.equal(await w.flow.produce(w.live), null);
  assert.equal(w.sent('create').length, 0);
});

test('a disconnected verify and an old draft revision are both refused with nothing written', async t => {
  const w = await world(t), applied = w.plan.applied;
  w.offline = true;
  const out = await w.flow.apply();
  assert.match(out.problems[0], /連不上生產服務/);
  assert.equal(out.retry, true);
  nothingWritten(w, applied);

  // 同一份草稿第 1 版已經核准建批，再拿第 0 版來套用
  w.offline = false;
  const old = w.plan;
  w.plan = editDraft(old, { layout: old.draft.layout });
  assert.equal((await w.flow.apply()).problems, undefined);
  await w.flow.produce(w.live);
  const after = w.plan;
  w.plan = { ...after, draft: old.draft };
  const stale = await w.flow.apply();
  assert.match(stale.problems[0], /草稿第 1 版已經核准過/);
  assert.deepEqual([w.plan.applied, w.ledger.listRuns().length, w.sent('create').length], [after.applied, 1, 1]);
});

test('a double click and a double produce make one batch and one dispatch', async t => {
  const w = await world(t);
  const release = w.hold();
  const first = w.flow.apply(), second = w.flow.apply();
  release();
  assert.equal(await second, null, '核對中再按不做事');
  assert.equal((await first).problems, undefined);
  const [a, b] = await Promise.all([w.flow.produce(w.live), w.flow.produce(w.live)]);
  assert.equal(a.id, b.id);
  assert.deepEqual([w.simulations, w.sent('verify').length, w.ledger.listRuns().length, w.dispatches(a.id).length], [1, 1, 1, 1]);
  assert.equal(new Set(w.sent('create').map(body => body.approval.id)).size, 1);
});

test('after a lost reply the retry resends the same approval; the same id with other content conflicts; producing again gets a new id', async t => {
  const w = await world(t);
  assert.equal((await w.flow.apply()).problems, undefined);
  w.lose = 1;
  assert.equal(await w.flow.produce(w.live), null, '回覆遺失：畫面不知道建好了');
  assert.equal(w.ledger.listRuns().length, 1, '伺服器其實建好了');
  const run = await w.flow.produce(w.live);
  const [sent, again] = w.sent('create');
  assert.deepEqual(again, sent, '重試沿用同一個核准編號與相同內容');
  assert.deepEqual([w.ledger.listRuns().length, w.dispatches(run.id).length, run.approval.id], [1, 1, sent.approval.id]);
  const changed = { ...sent, approval: { ...sent.approval, draftRevision: 9 } };
  assert.equal((await w.api.create(changed)).code, 'approval_conflict');

  // 使用者結束這一批，按「再生產一批」：新的核准編號、新的一批
  await w.production.terminate('operator', { operator: 'tester', note: '再生產' });
  const next = await w.flow.produce(w.live);
  assert.notEqual(next.approval.id, sent.approval.id);
  assert.deepEqual([w.ledger.listRuns().length, w.dispatches(next.id).length], [2, 1]);
  assert.equal(w.simulations, 1);
});

test('a static page applies locally with no production service and nothing to send', () => {
  let simulations = 0, plan = switchOrder(restorePlan(null), 'SO-002', { newId: () => 'draft-pages' });
  const host = { plan: () => plan, terms: () => ({ scenario: 'baseline', lease: null }), showcase: null,
    commit(out) { plan = out.plan; }, changed: () => assert.fail('靜態版沒有核對') };
  const flow = createPlanApply({ host, simulate: (...args) => { simulations++; return runLayout(...args); } });
  const out = flow.apply();
  assert.deepEqual([plan.applied.orderId, simulations, flow.applying], ['SO-002', 1, false], '同一個呼叫裡就換好，沒有等任何回覆');
  return out.then(async done => {
    assert.equal(done.problems, undefined);
    assert.equal(flow.createBlock(done.result), null);
    assert.equal(await flow.produce(done.result), null);
  });
});

test('after a reload the page reads the ledger first and sends nothing; when it cannot, creating a batch is held back', async t => {
  const w = await world(t);
  assert.equal((await w.flow.apply()).problems, undefined);
  await w.flow.produce(w.live);
  const before = w.calls.length;
  // 重新整理：新的驅動端接同一個批次帳，記憶體裡的請求沒了
  const reloaded = w.driver(() => {}, { api: w.api });
  await reloaded.restore();
  const after = w.calls.slice(before).map(c => c[0]);
  assert.equal(after[0], 'latest', '先查帳');
  assert.deepEqual(after.filter(kind => kind !== 'latest'), [], '不自動核對或重送');
  assert.deepEqual([reloaded.checked, reloaded.batch.run.id, w.ledger.listRuns().length], [true, w.ledger.listRuns()[0].id, 1]);

  const offline = await world(t, { offlineLedger: true });
  assert.equal(offline.production.checked, false);
  assert.equal(offline.flow.createBlock(offline.live), UNCHECKED);
  assert.equal(await offline.flow.produce(offline.live), null);
  assert.equal(offline.sent('create').length, 0);
});

test('until the page has read the ledger, applying is refused before anything is written', async t => {
  const w = await world(t, { offlineLedger: true }), applied = w.plan.applied;
  assert.equal(w.flow.block(), UNCHECKED);
  const out = await w.flow.apply();
  assert.equal(out.problems[0], UNCHECKED);
  assert.deepEqual([w.sent('verify').length, w.simulations], [0, 0]);
  nothingWritten(w, applied);
});

test('on a server-driven page, a lost create reply whose batch has finished does not swallow the next deliberate produce', async t => {
  const w = await world(t, { remote: true });
  assert.equal((await w.flow.apply()).problems, undefined);
  w.lose = 1;
  assert.equal(await w.flow.produce(w.live), null, '回覆遺失');
  const first = w.production.batch.run; // 輪詢看到伺服器其實建好的那一批
  assert.equal(first.approval.id, w.sent('create')[0].approval.id);
  // 這批結束後，使用者按「再生產一批」：第一次就建新的一批
  const end = { event_id: sequenceId(first.id, 'production.terminated', w.production.batch.state.seq + 1), production_run_id: first.id,
    order_id: first.orderId, schedule_revision: 1, type: 'production.terminated', sim_tick: 0, reason: 'operator' };
  assert.equal(w.ledger.appendEvent(first.id, end).ok, true);
  await w.production.poll();
  assert.equal(w.production.status(), 'terminated');
  const next = await w.flow.produce(w.live);
  assert.notEqual(next.approval.id, first.approval.id);
  assert.equal(w.ledger.listRuns().length, 2);
});

test('while the server is verifying, creating a batch from the bar is held back', async t => {
  const w = await world(t);
  const release = w.hold();
  const applying = w.flow.apply();
  assert.match(w.flow.createBlock(w.live), /核對/);
  assert.equal(await w.flow.produce(w.live), null);
  release();
  await applying;
  assert.equal(w.flow.createBlock(w.live), null);
});
