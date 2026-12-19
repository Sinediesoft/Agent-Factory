// P2-4：Hermes 的寫入工具。domain 結果在 agent-tools.js，版號、先存再寫與重播在 hermes-tools.js。
import assert from 'node:assert/strict';
import test from 'node:test';
import { ORDERS } from '../src/config.js';
import { TOOL_NAMES, runTool } from '../src/agent-tools.js';
import { commitModule, defaultResources, factoryConfig, nextModule, placementTargets, restoreFactoryLayout } from '../src/factory-layout.js';
import { createToolRunner, draftContext } from '../src/hermes-tools.js';
import { buildSimulation, validateSimulation } from '../src/sim.js';
import { MemoryStorage } from './memory-storage.js';

const draftOf = (over = {}) => ({ id: 'draft-1', revision: 3, orderId: 'SO-001', layout: restoreFactoryLayout(), resources: defaultResources(), ...over });
// 依序呼叫工具，成功的寫入照 editDraft 的方式寫回（版號加一）。任何一個失敗就讓測試失敗
function script(draft, calls) {
  for (const [name, args] of calls) {
    const out = runTool(name, draft, args);
    assert.ok(out.ok, `${name} ${JSON.stringify(args)}：${out.text.split('\n完整資料')[0]}`);
    if (out.change) draft = { ...draft, ...out.change, revision: draft.revision + 1 };
  }
  return draft;
}
const withStock = (more, base = defaultResources()) =>
  ({ ...base, stock: Object.fromEntries(Object.entries(base.stock).map(([t, n]) => [t, n + (more[t] ?? 0)])) });

// 空場地（保留主環）建出 SO-001：四個區域樣板、兩支手臂、七台機台
const buildFromEmpty = [
  ['clear_layout', {}],
  ['place_tracks', { template: { kind: 'zone_hub', attach: { rail: 'JCT-CNC', port: 1 }, docks: 3 } }],
  ['place_tracks', { template: { kind: 'zone_hub', attach: { rail: 'JCT-GRIND', port: 1 }, docks: 3 } }],
  ['place_tracks', { template: { kind: 'zone_hub', attach: { rail: 'JCT-WIRE', port: 1 }, docks: 3 } }],
  ['place_tracks', { template: { kind: 'zone_hub', attach: { rail: 'JCT-EDM', port: 1 }, docks: 2 } }],
  ['place_arms', { arms: [{ dock: 'SPUR-03' }, { dock: 'SPUR-08' }] }],
  ['place_machines', { machines: [['rough', 'SPUR-01'], ['feature', 'SPUR-02'], ['finish', 'SPUR-05'], ['cmm', 'SPUR-06'],
    ['wire', 'SPUR-07'], ['grind', 'SPUR-11'], ['edm', 'SPUR-10']].map(([type, dock]) => ({ type, dock })) }],
];

test('the front end answers the thirteen tools of the contract', () => {
  assert.deepEqual([...TOOL_NAMES].sort(), ['clear_layout', 'clear_machines', 'compare_options', 'get_layout', 'get_resources', 'list_recipes',
    'move_module', 'place_arms', 'place_handoffs', 'place_machines', 'place_tracks', 'remove_module', 'run_simulation']);
});

test('the tools build an SO-001 line from the empty floor that passes the layout checks and the simulation', () => {
  const empty = script(draftOf(), buildFromEmpty.slice(0, 1));
  const kept = runTool('get_layout', empty).data;
  assert.equal(kept.modules.length, 21); // 主環、六個轉盤、四個料倉與換爪站環軌、五段固定停靠支軌
  assert.deepEqual(kept.modules.filter(m => m.group !== 'rail'), []);
  assert.deepEqual(runTool('get_resources', empty).data.types.filter(t => t.placed).map(t => [t.type, t.placed, t.available]),
    [['straight', 6, 0], ['ring', 4, 4], ['junction', 6, 0]]);

  const built = script(draftOf(), buildFromEmpty);
  assert.equal(built.revision, 3 + buildFromEmpty.length);
  const layout = runTool('get_layout', built).data;
  assert.deepEqual(layout.issues, []);
  assert.deepEqual(layout.networks.map(n => [n.id, n.arms]), [['NET-1', ['R1', 'R2']]]);
  const sim = runTool('run_simulation', built).data;
  assert.deepEqual(sim.problems, []);
  assert.deepEqual([sim.piecesDone, sim.operations, sim.completedMinutes, sim.lateMinutes], [6, 42, 242.6, 2.6]);
  assert.equal(sim.plan_id, `draft-1@${built.revision}`);
  assert.ok(sim.armUtilization.R1 > 0 && sim.machineUtilization['WIRE-01'] > 0);
  // 庫存用完了：再放一段停靠支軌照實回報
  const more = runTool('place_tracks', built, { pieces: [{ shape: 'dock', attach: { rail: 'LOOP-04', port: 0 } }] });
  assert.equal(more.ok, false);
  assert.match(more.text, /停靠支軌 可用 0 段/);
});

test('a second rail network is built through the back face of a handoff and runs SO-001', () => {
  const start = draftOf({ resources: withStock({ dock: 4, ring: 1, robot: 1, handoff: 1, toolrack: 1 }) });
  const draft = script(start, [
    ['remove_module', { ids: ['WIRE-01'] }],
    ['place_handoffs', { handoffs: [{ docks: ['A'] }] }],
    ['place_tracks', { pieces: [{ shape: 'dock', attach: { stop: 'XFER-01' } }] }],
    ['place_tracks', { template: { kind: 'zone_hub', attach: { rail: 'SPUR-01', port: 0 }, docks: 3 } }],
    ['place_machines', { machines: [{ type: 'wire', dock: 'SPUR-03' }, { type: 'toolrack', dock: 'SPUR-04' }] }],
    ['place_arms', { arms: [{ dock: 'SPUR-02' }] }],
  ]);
  const layout = runTool('get_layout', draft).data;
  assert.deepEqual(layout.networks.map(n => [n.id, n.arms, n.toolDocks]), [['NET-1', ['R1', 'R2'], ['T1', 'T2']], ['NET-2', ['R3'], ['RACK-01']]]);
  assert.deepEqual(layout.handoffs, [{ id: 'XFER-01', faces: [{ network: 'NET-1', dock: 'A' }, { network: 'NET-2', dock: 'SPUR-01' }] }]);
  const sim = runTool('run_simulation', draft).data;
  assert.deepEqual([sim.problems, sim.piecesDone], [[], 6]);
  // 指定的背面停靠位不對：整批不寫
  const wrong = runTool('place_handoffs', script(start, [['remove_module', { ids: ['WIRE-01'] }]]), { handoffs: [{ docks: ['A', 'B'] }] });
  assert.equal(wrong.ok, false);
  assert.match(wrong.data.items[0].error, /背面還沒有停靠位，不是 B/);
});

test('the plan section 3 layout simulates 248.4 minutes and the feature CNC at B compares at 219.2, same as sim.js', () => {
  const section3 = [['rough', 'CNC-L01'], ['grind', 'GRIND-01'], ['wire', 'A'], ['feature', 'CNC-R02'], ['edm', 'EDM-01'],
    ['finish', 'CNC-L02'], ['cmm', 'CMM-01'], ['rough', 'CNC-R01']].map(([type, dock]) => ({ type, dock }));
  const draft = script(draftOf(), [['clear_machines', {}], ['place_machines', { machines: section3 }]]);
  assert.equal(runTool('run_simulation', draft).data.completedMinutes, 248.4);

  const addFeature = { name: 'place_machines', arguments: { machines: [{ type: 'feature', dock: 'B' }] } };
  const before = JSON.stringify(draft);
  const compared = runTool('compare_options', draft, { options: [
    { label: '不加' }, { label: 'B 位加特徵加工', edits: [addFeature], purchase: { feature: 1 } }, { label: '沒買就加', edits: [addFeature] },
  ] }).data.options;
  assert.equal(JSON.stringify(draft), before);
  assert.deepEqual(compared.map(o => [o.label, o.completedMinutes, o.rank]), [['不加', 248.4, 2], ['B 位加特徵加工', 219.2, 1], ['沒買就加', null, null]]);
  assert.deepEqual(compared[1].purchase, [{ type: 'feature', label: 'CNC 特徵加工', quantity: 1, price: 420, subtotal: 420 }]);
  assert.deepEqual([compared[1].changes, compared[1].equipment], [1, [{ type: 'feature', label: 'CNC 特徵加工', change: 1 }]]);
  assert.match(compared[2].problems[0], /CNC 特徵加工 可用 0 台/);

  // 交叉核對：同一份布局直接跑 sim.js
  let layout = draft.layout;
  const row = nextModule(layout, 'feature');
  layout = commitModule(layout, row, placementTargets(layout, row, 0).find(t => t.id === 'B').pose);
  const direct = buildSimulation(factoryConfig(layout, ORDERS['SO-001']));
  assert.deepEqual(validateSimulation(direct), []);
  assert.equal(Math.round(direct.stats.completedAtMinutes * 10) / 10, 219.2);
});

test('SO-002 without a grinder reports the missing step instead of a finish time', () => {
  const draft = script(draftOf({ orderId: 'SO-002' }), [['remove_module', { ids: ['GRIND-01'] }]]);
  const sim = runTool('run_simulation', draft);
  assert.deepEqual(sim.data.problems, ['平面研磨：沒有接軌的平面研磨機']);
  assert.equal(sim.data.completedMinutes, null);
  assert.match(sim.text, /^無法模擬：平面研磨：沒有接軌的平面研磨機/);
  assert.equal(runTool('list_recipes', draft).data.current, 'SO-002');
});

// 每個寫入工具：成功（版號加一、寫一次）、部分失敗（整批不寫）、重播（只執行一次）
const NOW = Date.parse('2026-12-19T12:00:00Z');
const noWire = () => draftOf({ layout: script(draftOf(), [['remove_module', { ids: ['WIRE-01'] }]]).layout,
  resources: withStock({ handoff: 1, toolrack: 1, robot: 1, dock: 1 }) });
const cases = [
  { name: 'clear_layout', ok: {} },
  { name: 'clear_machines', ok: {} },
  { name: 'place_tracks', draft: () => draftOf({ resources: withStock({ dock: 1 }) }), ok: { pieces: [{ shape: 'dock', attach: { rail: 'RING-EDM', port: 2 } }] },
    bad: { pieces: [{ shape: 'dock', attach: { rail: 'RING-EDM', port: 2 } }, { shape: 'dock', attach: { rail: 'NOPE', port: 0 } }] } },
  { name: 'place_arms', draft: noWire, ok: { arms: [{ dock: 'A' }] }, bad: { arms: [{ dock: 'A' }, { dock: 'RAW' }] } },
  { name: 'place_handoffs', draft: noWire, ok: { handoffs: [{ docks: ['A'] }] }, bad: { handoffs: [{ docks: ['A'] }, { docks: ['B'] }] } },
  { name: 'place_machines', draft: noWire, ok: { machines: [{ type: 'wire', dock: 'B' }] },
    bad: { machines: [{ type: 'toolrack', dock: 'B' }, { type: 'laser', dock: 'A' }] } },
  { name: 'move_module', ok: { id: 'WIRE-01', dock: 'B' }, bad: { id: 'WIRE-01', dock: 'RAW' } },
  { name: 'remove_module', ok: { ids: ['WIRE-01', 'R2'] }, bad: { ids: ['WIRE-01', 'DOCK-RAW'] } },
];
function runner(draft) {
  const sent = [], commits = [];
  const scene = { draft: () => draft, commit: change => commits.push(change) };
  const tools = createToolRunner({ storage: new MemoryStorage(), send: async (runId, callId, body) => { sent.push(body); return { status: 'accepted' }; } });
  const call = (name, args, over = {}) => ({ run_id: 'run-1', id: 'call-1', name, arguments: args, context: draftContext(draft),
    expires_at: new Date(NOW + 60_000).toISOString(), ...over });
  const env = { runId: 'run-1', context: draftContext(draft), now: NOW };
  return { sent, commits, handle: c => tools.handle(c, env, scene).sent, call };
}
for (const c of cases) {
  test(`${c.name} writes once on success, nothing on a partial failure, and a replay does not write again`, async () => {
    const draft = (c.draft ?? draftOf)();
    const ok = runner(draft);
    await ok.handle(ok.call(c.name, c.ok));
    assert.equal(ok.sent[0].ok, true, ok.sent[0].text);
    assert.equal(ok.sent[0].result_revision, 4);
    assert.equal(ok.commits.length, 1);
    assert.notDeepEqual(ok.commits[0].layout, draft.layout);
    await ok.handle(ok.call(c.name, c.ok)); // SSE 重播同一個呼叫
    assert.equal(ok.commits.length, 1);
    if (!c.bad) return; // 清空沒有逐項參數，不會部分失敗
    const bad = runner(draft);
    await bad.handle(bad.call(c.name, c.bad));
    assert.equal(bad.sent[0].ok, false);
    assert.equal(bad.sent[0].result_revision, 3);
    assert.equal(bad.commits.length, 0);
    assert.match(bad.sent[0].text, /沒有寫入草稿/);
    if (c.bad.pieces || c.bad.arms || c.bad.handoffs || c.bad.machines || c.bad.ids) {
      assert.deepEqual(bad.sent[0].data.items.map(i => i.ok), [true, false]); // 第一項本來會成功，照樣不寫
    }
  });
}

test('a write call planned for another recipe version is refused and leaves the draft alone', async () => {
  const draft = draftOf(), r = runner(draft);
  await r.handle(r.call('clear_layout', {}, { context: { ...draftContext(draft), recipe_version: '9.9-unknown' } }));
  assert.equal(r.sent[0].ok, false);
  assert.equal(r.sent[0].result_revision, 3);
  assert.equal(r.commits.length, 0);
});
