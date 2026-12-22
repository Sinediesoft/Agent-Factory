// P7-4：兩臂不同站同一個 tick 進站的可重播布局。瀏覽器裡的五頁與逐幀畫面由 tools/p7-pages-check.mjs 驗
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runTool } from '../src/agent-tools.js';
import { batchInput } from '../src/plan-approval.js';
import { batchLabel } from '../src/production-board.js';
import { equipment } from '../src/evidence.js';
import { factoryConfig } from '../src/factory-layout.js';
import { createPaintLog } from '../src/paint-log.js';
import { applyDraft, editDraft, restorePlan, switchOrder } from '../src/plan-state.js';
import { operationsOf } from '../src/production-run.js';
import { BASELINE } from '../src/scenario-readings.js';
import { ended, frames, setup } from './production-harness.js';
import { chainCell, southCell } from './rail-cells.js';

const { orderId, edits, gate } = JSON.parse(readFileSync(new URL('./fixtures/p7/same-tick.json', import.meta.url), 'utf8'));
const ids = gate.operations.map(op => op.id);

// 從出廠草稿照順序跑工具、套用，回正式布局與時刻表
function build() {
  let plan = switchOrder(restorePlan(null), orderId);
  for (const [name, args] of edits) {
    const out = runTool(name, plan.draft, args);
    assert.ok(out.ok, out.text);
    plan = editDraft(plan, out.change);
  }
  const { plan: { applied }, result, problems } = applyDraft(plan);
  assert.equal(problems, undefined);
  return { applied, run: result.run };
}
const { applied, run } = build();
const armFor = op => run.spans.filter(s => s.arm && s.piece === op.piece && s.station === op.station && s.mode === 'place' && s.end <= op.start).at(-1).arm;
const batch = scenario => batchInput(applied, run, { approvalId: crypto.randomUUID(), scenario });

test('the layout puts two pieces on two stations at the same tick, each carried by its own arm, every time it is rebuilt', () => {
  const at = sim => operationsOf(sim).filter(op => op.start === gate.tick);
  assert.deepEqual(at(run).map(op => ({ id: op.id, station: op.station, arm: armFor(op) })).sort((a, b) => a.id.localeCompare(b.id)), gate.operations);
  for (let i = 0; i < 2; i++) assert.deepEqual(operationsOf(build().run), operationsOf(run));
  assert.deepEqual(applied.basis.purchases, []);
});

// 伺服器重算核准的布局、真的批次帳與 MockMes，跑到這個 tick
async function reach(t, scenario, until) {
  const env = await setup(t), d = env.driver();
  assert.ok(await d.create(batch(scenario)), d.error);
  await d.start();
  await frames(d, env.fake, { until: until(d) });
  return d;
}
const atGate = d => d.batch.events.filter(e => ids.includes(e.operation_id) && e.sim_tick === gate.tick);

test('both pieces are read and matched before either station tracks in', async t => {
  const d = await reach(t, BASELINE, ended);
  assert.equal(d.status(), 'completed');
  const seen = atGate(d);
  assert.deepEqual(seen.map(e => e.type), ['recognition.completed', 'recognition.completed', 'mes.track_in', 'mes.track_in']);
  assert.deepEqual(seen.slice(0, 2).map(e => e.result), ['match', 'match']);
  assert.deepEqual(new Set(seen.slice(2).map(e => e.operation_id)), new Set(ids));
});

for (const wrong of ids) {
  test(`a wrong piece at ${wrong} stops the line with no track-in at either station`, async t => {
    const [piece, step] = wrong.split('-');
    const d = await reach(t, { name: 'swap', seed: 1, inject: [{ kind: 'swap', at: { piece, step }, actual_piece: 'P04' }] }, ended);
    assert.deepEqual([d.status(), d.batch.state.interlock.reason, d.batch.state.interlock.operation_id], ['stopped', 'mismatch', wrong]);
    assert.equal(atGate(d).filter(e => e.type === 'mes.track_in').length, 0);
    assert.equal(d.batch.transactions.filter(x => ids.some(id => x.event_id.endsWith(`:${id}:track_in`))).length, 0);
    assert.deepEqual(Object.keys(d.gates(gate.tick)).sort(), gate.operations.map(op => op.station).sort());
  });
}

// 匯出走布局快照，3D 與排程走解算後的設定，兩條路要指到同一個路網與停靠位
for (const [name, layout] of [['shipped', restorePlan(null).applied.layout], ['same-tick', applied.layout], ['two networks', southCell()], ['three networks', chainCell()]]) {
  test(`the equipment list matches the solved layout: ${name}`, () => {
    const config = factoryConfig(layout), rows = equipment(layout), byId = new Map(rows.map(r => [r.id, r]));
    const seats = [...Object.entries(config.stations), ...Object.entries(config.armPlacements)];
    assert.deepEqual(seats.map(([id]) => [id, byId.get(id).network, byId.get(id).dock]),
      seats.map(([id, seat]) => [id, config.networks.find(n => n.docks.includes(seat.socket)).id, seat.socket]));
    for (const id of Object.keys(config.stations)) assert.equal(byId.get(id).network, config.locationNetwork[id]);
    assert.deepEqual(rows.filter(r => r.faces), config.handoffs.map(h => ({ id: h.id, type: 'handoff', faces: h.faces.map(({ network, dock }) => ({ network, dock })) })));
  });
}

test('the history says which batch and dispatch it belongs to, and whether that batch is the current one', () => {
  const view = { run: { id: 'prod-1', orderId: 'SO-001' }, state: { revision: 2, published: 1 } };
  assert.equal(batchLabel(view, false), '目前批次 prod-1 · SO-001 · 第 2 版派工（等 MES 確認）');
  assert.equal(batchLabel({ ...view, state: { revision: 2, published: 2 } }, true), '歷史批次 prod-1 · SO-001 · 第 2 版派工（MES 已確認）');
});

test('a paint is counted once the page and its picture are drawn, and time spent in the background is not', async () => {
  let clock = 0, loaded;
  const doc = Object.assign(new EventTarget(), { hidden: false, body: { dataset: {} } }), queue = [];
  const log = createPaintLog({ doc, now: () => clock, frame: fn => queue.push(fn), pictures: () => new Promise(done => { loaded = done; }) });
  const draw = async at => { queue.splice(0).forEach(fn => fn()); clock = at; loaded(); await new Promise(setImmediate); };
  const track = (seq, sample = true) => log.track({ run: { id: 'r' }, state: { seq } }, { received: clock, sample });

  track(1);
  assert.equal(doc.body.dataset.painted, undefined);
  await draw(30);
  assert.deepEqual([doc.body.dataset.painted, log.samples.get('r')], ['r:1', [30]]);

  track(2);
  clock = 40;
  doc.dispatchEvent(new Event('visibilitychange')); // 到背景再回來，中間沒有畫
  await draw(9000);
  assert.deepEqual([doc.body.dataset.painted, log.samples.get('r')], ['r:2', [30]]);

  track(3, false); // 開頁接回、換批不算
  await draw(9010);
  assert.deepEqual([doc.body.dataset.painted, log.samples.get('r')], ['r:3', [30]]);
});
