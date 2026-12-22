// P7-1：工單檢查、伺服器重算核准的方案、舊批次重播
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runTool } from '../src/agent-tools.js';
import { ORDERS } from '../src/config.js';
import { batchInput } from '../src/plan-approval.js';
import { pickOption, planId, rankOptions } from '../src/plan-options.js';
import { applyDraft, discardDraft, editDraft, restorePlan, runLayout, switchOrder } from '../src/plan-state.js';
import { newRun, routingOf } from '../src/production-run.js';
import { readWorkOrder, registerWorkOrder } from '../src/work-order.js';
import { OPTIONS } from '../tools/p7-baseline.mjs';
import { ended, frames, setup } from './production-harness.js';

const FILE = readFileSync(new URL('./fixtures/p7/work-order-so001.json', import.meta.url), 'utf8');
const fileWith = change => JSON.stringify({ ...JSON.parse(FILE), ...change });
const { workOrder } = readWorkOrder(FILE);

const fresh = () => { let n = 0; return restorePlan(null, { newId: () => `draft-${++n}` }); };
const compare = plan => runTool('compare_options', { ...plan.draft, base: plan.applied.layout }, { options: OPTIONS }).comparison;
// 使用者在方案表選用（含確認增購）並套用，回要送給伺服器的內容
function approve(plan, index, { purchase, approvalId = 'approval-1' } = {}) {
  const picked = pickOption(plan.draft, compare(plan), index);
  const edited = editDraft(plan, picked.change, { purchase: purchase ?? picked.purchase });
  const { plan: applied, result } = applyDraft(edited);
  return { plan: applied, body: batchInput(applied.applied, result.run, { approvalId, scenario: { name: 'normal', seed: 1, inject: [] } }) };
}
const nothing = ledger => assert.deepEqual([ledger.listRuns().length, ledger.status().pending], [0, 0]);

// ── 工單 ──

test('a synthetic work order maps to its demo order; anything that differs from the demo order is listed', () => {
  assert.deepEqual(workOrder, { source: 'DEMO-MES', externalId: 'WO-2026-0001', version: 1, orderId: 'SO-001',
    recipe: { id: 'PHONE-MOLD-6', version: '1.74-cmm-synthetic' }, quantity: 6, dueMinutes: 240 });
  for (const [change, reason] of [[{ demo_order: 'MES-X' }, /MES-X/], [{ demo_order: undefined }, /未填/], [{ demo_order: 'toString' }, /toString/],
    [{ recipe: { id: 'PHONE-MOLD-6', version: '2.0' } }, /配方版本是 2\.0/], [{ quantity: 7 }, /件數是 7/], [{ due_minutes: 100 }, /交期/],
    [{ version: 0 }, /版號/], [{ external_id: '' }, /外部單號/], [{ note: 'x' }, /不認得的欄位 note/], [{ schema: 'v2' }, /schema/]]) {
    const out = readWorkOrder(fileWith(change));
    assert.equal(out.ok, false);
    assert.match(out.problems.join('、'), reason);
  }
  for (const text of ['', '{', 'null', '[]', '3']) assert.equal(readWorkOrder(text).ok, false);
});

test('resending the same work order does not register it twice; changed content under one version is a conflict', () => {
  const first = registerWorkOrder([], workOrder);
  assert.deepEqual([first.status, first.list.length], ['new', 1]);
  const again = registerWorkOrder(first.list, structuredClone(workOrder));
  assert.deepEqual([again.status, again.list], ['repeated', first.list]);
  assert.equal(registerWorkOrder(first.list, { ...workOrder, quantity: 4 }).status, 'conflict');
  const second = registerWorkOrder(first.list, { ...workOrder, version: 2 });
  assert.deepEqual([second.status, second.list.length], ['new', 2]);
  assert.equal(registerWorkOrder([{ ...workOrder, version: 2 }], workOrder).status, 'outdated');
  assert.equal(registerWorkOrder(first.list, { ...workOrder, source: 'OTHER' }).status, 'new');
});

test('the work order follows the draft into the applied plan and survives a reload; changing orders drops it', () => {
  const plan = switchOrder(fresh(), 'SO-001', { workOrder, newId: () => 'draft-wo' });
  const { plan: applied } = applyDraft(plan);
  const reloaded = restorePlan(JSON.stringify(applied));
  assert.deepEqual(reloaded, applied);
  assert.deepEqual([reloaded.applied.workOrder, discardDraft(reloaded).draft.workOrder], [workOrder, workOrder]);
  assert.equal(switchOrder(applied, 'SO-002').draft.workOrder, null);
});

// ── 伺服器重算 ──

test('an approved plan is recomputed by the server, and sending it twice gives one batch and one dispatch', async t => {
  const { api, ledger } = await setup(t);
  const { body } = approve(switchOrder(fresh(), 'SO-001', { workOrder }), 1);
  assert.deepEqual(await api.verify(body), { status: 200, ok: true, replayed: null });
  nothing(ledger); // 核對不寫入
  const [a, b] = await Promise.all([api.create(body), api.create(body)]);
  assert.deepEqual([a.ok, b.ok, a.run.id], [true, true, b.run.id]);
  assert.equal(ledger.listRuns().length, 1);
  const { run } = ledger.getRun(a.run.id);
  assert.deepEqual([run.approval.workOrder, run.approval.completedTick, run.routingVersion], [workOrder, 135591, 'network-v1']);
  assert.equal((await api.create({ ...body, approval: { ...body.approval, draftRevision: 9 } })).code, 'approval_conflict');
  // 同一份布局再生產一批要有自己的核准編號
  assert.notEqual((await api.create({ ...body, approval: { ...body.approval, id: 'approval-2' } })).run.id, run.id);
});

test('pressing apply twice through the driver opens the same batch and publishes it once', async t => {
  const { ledger, ...env } = await setup(t), d = env.driver();
  const { body } = approve(fresh(), 1);
  const [a, b] = await Promise.all([d.create(body), d.create(body)]);
  assert.equal(a.id, b.id);
  assert.deepEqual([d.status(), d.batch.state.published, ledger.listRuns().length], ['ready', 1, 1]);
});

test('when the service cannot be reached the plan is not treated as verified', async t => {
  const env = await setup(t), d = env.driver();
  const { body } = approve(fresh(), 1);
  env.api.verify = async () => ({ status: 0, ok: false, code: 'offline', message: 'Failed to fetch' });
  assert.match(await d.verify(body), /連不上生產服務/);
  nothing(env.ledger);
});

test('any difference from what the user confirmed is refused with no batch and no dispatch', async t => {
  const { api, ledger } = await setup(t);
  const { body } = approve(fresh(), 1), { approval, resources, revisions: [plan] } = body;
  const other = approve(fresh(), 2).body;
  const wire = resources.stock.wire;
  const cases = {
    bad_request: [{ approval: undefined }, { approval: {} }, { layout: { version: 2, modules: [] } }, { resources: {} }],
    unknown_order: [{ orderId: 'MES-X' }, { orderId: 'constructor' }],
    recipe_changed: [{ recipeVersion: '0.9' }, { recipeCode: 'SP3' }],
    simulator_changed: [{ routingVersion: 'shipped-v0' }, { routingVersion: undefined }, { approval: { ...approval, simulator: 'old' } }],
    schedule_changed: [{ approval: { ...approval, completedTick: approval.completedTick - 1 } }, { layout: other.layout, resources: other.resources, approval: other.approval },
      { revisions: [{ ...plan, operations: plan.operations.map((op, i) => i ? op : { ...op, end: op.end + 1 }) }] }],
    unconfirmed_stock: [{ resources: { ...resources, stock: { ...resources.stock, wire: wire + 1 } } }],
    infeasible: [{ resources: { ...resources, stock: { ...resources.stock, wire: 0 } }, approval: { ...approval, stockEdits: { wire: -wire } } }],
    work_order_mismatch: [{ approval: { ...approval, workOrder: { ...workOrder, orderId: 'SO-002' } } }],
  };
  // 有增購而方案對不上時，先擋庫存或時刻表都可以，這裡只換布局以外的欄位
  cases.schedule_changed[1] = { revisions: other.revisions, approval: { ...approval, completedTick: other.approval.completedTick } };
  for (const [code, changes] of Object.entries(cases)) for (const change of changes) {
    const reply = await api.verify({ ...body, ...change });
    assert.equal(reply.code, code, `${code}：${JSON.stringify(change).slice(0, 120)} → ${reply.message}`);
  }
  // 真的送去建批也一樣（verify 只是先問）
  for (const change of [...Object.values(cases).flat()]) {
    const raw = await fetchCreate(api, { ...body, ...change });
    assert.equal(raw.ok, false);
  }
  nothing(ledger);
  assert.equal((await api.create(body)).ok, true);
});
// 測試用的 api.create 會把沒有 approval 的直接寫進帳，這裡要走真的路由
const fetchCreate = (api, body) => api.http.create(body);

test('stock may only grow by a purchase the user confirmed, at the price they saw', async t => {
  const { api, ledger } = await setup(t);
  const silent = approve(fresh(), 2, { purchase: [] }).body;
  assert.equal((await api.create(silent)).code, 'unconfirmed_stock');
  const { body } = approve(fresh(), 2);
  assert.deepEqual([body.approval.purchaseTotal, body.resources.stock.feature - body.approval.stockBefore.feature], [420, 1]);
  const repriced = { ...body, resources: { ...body.resources, prices: { ...body.resources.prices, feature: 500 } } };
  assert.equal((await api.create(repriced)).code, 'estimate_changed');
  assert.equal((await api.create({ ...body, approval: { ...body.approval, purchaseTotal: 0 } })).code, 'estimate_changed');
  nothing(ledger);
  assert.equal((await api.create(body)).ok, true);
});

test('a manual stock edit is recorded as an edit, and the next plan starts from the applied stock', async t => {
  const { api } = await setup(t);
  const start = fresh(), stock = { ...start.draft.resources.stock, feature: start.draft.resources.stock.feature + 2 };
  const edited = editDraft(start, { resources: { ...start.draft.resources, stock } }, { manual: true });
  const first = approve(edited, 1);
  assert.deepEqual([first.body.approval.stockEdits, first.body.approval.purchases], [{ feature: 2 }, []]);
  assert.equal((await api.create(first.body)).ok, true);
  const next = applyDraft(editDraft(first.plan, { layout: start.draft.layout }));
  const body = batchInput(next.plan.applied, next.result.run, { approvalId: 'approval-2', scenario: first.body.scenario });
  assert.deepEqual([body.approval.stockBefore.feature, body.approval.stockEdits], [stock.feature, {}]);
  assert.equal((await api.create(body)).ok, true);
});

test('an older revision of a draft cannot be approved after a newer one, and a changed draft voids the comparison', async t => {
  const { api, ledger } = await setup(t);
  const start = fresh(), old = approve(start, 1);
  const again = applyDraft(editDraft(old.plan, { layout: start.draft.layout }));
  const newer = batchInput(again.plan.applied, again.result.run, { approvalId: 'approval-2', scenario: old.body.scenario });
  assert.equal((await api.create(newer)).ok, true);
  assert.equal((await api.create(old.body)).code, 'stale_plan');
  assert.equal(ledger.listRuns().length, 1);
  assert.match(pickOption(old.plan.draft, compare(start), 1).error, /失效/);
});

test('the server refuses a work order whose content changed under the same version', async t => {
  const { api, ledger } = await setup(t);
  const { body } = approve(switchOrder(fresh(), 'SO-001', { workOrder }), 1);
  assert.equal((await api.create(body)).ok, true);
  const two = switchOrder(fresh(), 'SO-002', { newId: () => 'draft-two',
    workOrder: { ...workOrder, orderId: 'SO-002', recipe: { id: ORDERS['SO-002'].recipe.id, version: ORDERS['SO-002'].recipe.version }, dueMinutes: 180 } });
  const { plan, result } = applyDraft(two);
  const changed = batchInput(plan.applied, result.run, { approvalId: 'approval-2', scenario: body.scenario });
  assert.equal((await api.create(changed)).code, 'work_order_conflict');
  assert.equal(ledger.listRuns().length, 1);
});

// ── 比較 ──

test('a comparison keeps the inputs it was computed from, and ranks late options by tick rather than rounded minutes', () => {
  const plan = fresh(), out = compare(plan);
  const { input } = out;
  assert.deepEqual([input.orderId, input.recipe.version, input.draft, input.routingVersion, input.simulator],
    ['SO-001', '1.74-cmm-synthetic', { id: plan.draft.id, revision: 0 }, 'network-v1', 'mvp-0.2-cmm']);
  assert.equal(out.planId, planId(plan.draft));
  assert.deepEqual(out.rows.map(r => r.completedTick), [147606, 135591, 135591]);
  // 從快照重算，得到同一張表
  const replay = runTool('compare_options', { ...input.draft, orderId: input.orderId, layout: input.layout, resources: input.resources, base: input.base },
    { options: OPTIONS }).comparison;
  assert.deepEqual(replay, out);
  const row = (index, completedTick) => ({ index, label: `${index}`, problems: [], completedTick, completedMinutes: 250, lateMinutes: 10, changes: 0, purchase: [] });
  assert.deepEqual(rankOptions([row(0, 150012), row(1, 150008)]).order, [1, 0]);
});

// ── 舊批次 ──

test('a batch recorded without a routing version replays on the shipped timetable, including an isolation reschedule', async t => {
  const env = await setup(t), { applied } = restorePlan(null);
  const { run: sim } = runLayout(applied.layout, 'SO-001', applied.resources, { routing: 'shipped-v0' });
  const scenario = { name: 'swap', seed: 1, inject: [{ kind: 'swap', at: { piece: 'P03', step: 'WIRE' }, actual_piece: 'P04' }] };
  const { id, date, routingVersion, ...old } = newRun({ id: '', date: '', orderId: 'SO-001', sim, scenario });
  const d = env.driver(), run = await d.create({ ...old, layout: applied.layout, resources: applied.resources });
  assert.deepEqual([run.routingVersion, routingOf(run)], [undefined, 'shipped-v0']);
  const replay = runLayout(run.layout, run.orderId, run.resources, { routing: routingOf(run) }).run;
  assert.equal(replay.stats.completedTick, 154462);
  await d.start();
  await frames(d, env.fake, { until: ended(d) });
  assert.equal(d.status(), 'stopped');
  await d.isolate('測試員');
  assert.deepEqual([d.error, d.batch.state.revision], [null, 2]);
});

test('a plan saved before P7-1 still loads; its stock difference counts as a manual edit', () => {
  const { draft, applied } = fresh();
  const strip = ({ workOrder: _, purchases, stockEdits, basis, ...rest }) => rest;
  const resources = { ...draft.resources, stock: { ...draft.resources.stock, edm: draft.resources.stock.edm + 1 } };
  const plan = restorePlan(JSON.stringify({ draft: strip({ ...draft, resources }), applied: strip(applied) }));
  assert.deepEqual([plan.draft.stockEdits, plan.draft.purchases, plan.applied.workOrder], [{ edm: 1 }, [], null]);
  assert.equal(plan.applied.basis.draftId, `saved-${applied.appliedAt}`);
  assert.deepEqual(plan.applied.basis.stockBefore, applied.resources.stock);
});
