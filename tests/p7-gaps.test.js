// P7-0：接真實資料前要修的八個案例。每案跑兩個測試：
//   現況：鎖住目前的缺陷，證明案例真的重現
//   要求（todo）：修好後應有的結果。todo 失敗不擋測試，但會列在報告裡
// 修好一案時「現況」會失敗。把那一案的 gap() 改成一般 test()，只留要求。
import assert from 'node:assert/strict';
import test from 'node:test';
import { HttpMes } from '../services/mes/http-mes.js';
import { MockMes } from '../services/mes/mock-mes.js';
import { ProductionLedger } from '../services/production/store.js';
import { runTool } from '../src/agent-tools.js';
import { ORDERS } from '../src/config.js';
import { equipment } from '../src/evidence.js';
import { factoryConfig } from '../src/factory-layout.js';
import { applyDraft, runLayout } from '../src/plan-state.js';
import { DEFAULT_SETTINGS, makeEvent, operationsOf } from '../src/production-run.js';
import { judge } from '../src/recognition.js';
import { buildSimulation } from '../src/sim.js';
import { markOf } from '../src/workpiece-marking.js';
import { OPTIONS, currentSchedule, networkSchedule, readBaseline } from '../tools/p7-baseline.mjs';
import { input as runInput } from './production-harness.js';

const { input: { layout, resources }, output: baseline } = readBaseline();
const draft = (over = {}) => ({ id: 'p7', revision: 0, orderId: 'SO-001', layout, resources, base: layout, ...over });

function gap(name, observe, current, required) {
  test(`${name}｜現況`, async t => assert.deepEqual(await observe(t), current));
  test(`${name}｜要求`, { todo: 'P7 後續項目修正' }, async t => assert.deepEqual(await observe(t), required));
}
// 沒有明確拒絕而是程式錯誤（TypeError）時記成 crashed
const outcome = fn => {
  try { return fn() ? 'accepted' : 'rejected'; } catch (error) { return error instanceof TypeError ? 'crashed' : 'rejected'; }
};
function openLedger(t, mes = new MockMes(), adapter = 'mock') {
  const ledger = new ProductionLedger({ mes, adapter, now: () => Date.UTC(2026, 11, 22) });
  t.after(() => { ledger.close(); mes.close(); });
  return ledger;
}

// ── 1. 路由由配方 ID 決定 ──
const NETWORK = 147606, LEGACY = 154462, MOVED = 135591; // tick：246.010、257.437、225.985 分
gap('1 同布局同作業，只換配方 ID 不應改變完工時間',
  () => [currentSchedule(layout, 'SO-001', resources).completedTick, networkSchedule(layout, 'SO-001').completedTick],
  [LEGACY, NETWORK], [NETWORK, NETWORK]);

// ── 2. 移機效益混進演算法差異 ──
gap('2 三案要在同一套路由下比較，移機改善約 20 分鐘而不是 31.4',
  () => {
    const { rows } = runTool('compare_options', draft(), { options: OPTIONS }).comparison;
    return rows.map(r => [r.completedMinutes, r.purchaseTotal, r.recommended]);
  },
  [[257.4, 0, false], [226, 0, true], [226, 420, false]],
  [[246, 0, false], [226, 0, true], [226, 420, false]]);

// ── 3. 未知工單 ──
gap('3 未知工單在試排、工具、套用與建批都要明確拒絕',
  t => {
    const plan = { draft: draft({ orderId: 'MES-X' }), applied: { orderId: 'SO-001', layout, resources } };
    const before = structuredClone(plan), ledger = openLedger(t);
    const result = {
      simulate: outcome(() => !runLayout(layout, 'MES-X', resources).problems.length),
      tool: outcome(() => runTool('run_simulation', plan.draft).ok),
      apply: outcome(() => !applyDraft(plan).problems),
      create: outcome(() => ledger.createRun({ ...runInput('SO-001'), orderId: 'MES-X' }).ok),
      batches: ledger.listRuns().length,
    };
    assert.deepEqual(plan, before);
    return result;
  },
  { simulate: 'accepted', tool: 'crashed', apply: 'crashed', create: 'accepted', batches: 1 },
  { simulate: 'rejected', tool: 'rejected', apply: 'rejected', create: 'rejected', batches: 0 });

// ── 4. 返工路線（暫不支援，要明確拒絕）──
gap('4 重複工序的自訂路線要拒絕，不能建出工序 ID 相同的批次',
  t => {
    const plate = ORDERS['SO-002'], { route } = plate.recipe;
    const rework = { ...plate, quantity: 1, recipe: { ...plate.recipe, id: 'REWORK', route: [...route, ...route.slice(1)] } };
    let operations = [];
    const planned = outcome(() => {
      const config = factoryConfig(layout, rework);
      if (config.layoutIssues.length) return false;
      operations = operationsOf(buildSimulation(config));
      return true;
    });
    // 就算規劃端擋住了，後端也要自己擋：直接送五道、三個 ID 的工序
    const ids = ['P01-ROUGH-01', 'P01-GRIND-02', 'P01-CMM-03', 'P01-GRIND-02', 'P01-CMM-03'];
    const [first] = runInput('SO-002').revisions;
    const repeated = ids.map((id, i) => ({ ...first.operations.find(op => op.id === id), start: i * 10000, end: i * 10000 + 5000 }));
    const create = outcome(() => openLedger(t).createRun({ ...runInput('SO-002'),
      revisions: [{ ...first, operations: repeated, durationTicks: 50000 }] }).ok);
    return { planned, operations: operations.length, distinct: new Set(operations.map(op => op.id)).size, create };
  },
  { planned: 'accepted', operations: 5, distinct: 3, create: 'accepted' },
  { planned: 'rejected', operations: 0, distinct: 0, create: 'rejected' });

// ── 5. 同日同配方跨批 ──
// 兩批的 P01 刻同一個碼，光看讀值分不出來（現場試接前要有唯一件號）。
// 模擬端能做的是核對截圖歸屬：第一批拍的讀值不能記進第二批。
gap('5 第一批的截圖讀值不能算成第二批的辨識',
  async t => {
    const ledger = openLedger(t);
    const [first, second] = [1, 2].map(() => ledger.createRun(runInput('SO-001')).run);
    const op = second.revisions[0].operations[0];
    const mark = markOf({ ...first, piece: op.piece });
    assert.equal(mark.code, markOf({ ...second, piece: op.piece }).code); // 前提：兩批同碼
    assert.equal((await ledger.callMes(second.id, 'publish_schedule')).ok, true);
    const append = (seq, type, fields) => ledger.appendEvent(second.id, makeEvent(second, seq, type, fields));
    assert.equal(append(2, 'production.started', { sim_tick: 0 }).ok, true);
    const read = runId => ({ datamatrix: { text: mark.code, confidence: 1 }, ocr: { text: mark.serial, confidence: 1 },
      capture: { id: `${runId}:${op.id}:recognition:1` } });
    const recognize = reading => {
      const { result } = judge(reading, { code: second.recipeCode, piece: op.piece, date: second.date }, DEFAULT_SETTINGS.thresholds);
      return append(3, 'recognition.completed', { sim_tick: op.start, operation_id: op.id, station: op.station, attempt: 1, result, reading });
    };
    const foreign = recognize(read(first.id)).ok;
    // 擋掉別批的之後，自己這批的截圖要能照常入帳
    if (!foreign) assert.equal(recognize(read(second.id)).ok, true);
    return { foreign };
  },
  { foreign: true }, { foreign: false });

// ── 6. MES 只回已受理 ──
gap('6 MES 回 202 queued 且沒有交易 ID 時要留在待對帳',
  async t => {
    const mes = new HttpMes({ baseUrl: 'https://mes.invalid', token: 'test',
      fetch: async () => Response.json({ status: 'queued' }, { status: 202 }) });
    const ledger = openLedger(t, mes, 'http'), { run } = ledger.createRun(runInput('SO-001'));
    const reply = await ledger.callMes(run.id, 'publish_schedule');
    const { state, transactions } = ledger.getRun(run.id);
    return { ok: reply.ok, transactions: transactions.map(x => x.state), published: state.published };
  },
  { ok: true, transactions: ['confirmed'], published: 1 },
  { ok: false, transactions: ['pending'], published: 0 });

// ── 7. 比較工具在候選內清空 ──
for (const name of ['clear_layout', 'clear_machines']) {
  gap(`7 候選含 ${name} 時只有那一案不可行，其他方案照樣比較`,
    () => {
      const plan = draft(), before = structuredClone(plan);
      let out;
      try {
        out = runTool('compare_options', plan, { options: [{ label: '清空', edits: [{ name, arguments: {} }] }, OPTIONS[1]] });
      } catch (error) {
        return error.message;
      } finally {
        assert.deepEqual(plan, before); // 試算不寫草稿
      }
      const [cleared, moved] = out.comparison.rows;
      return { reason: cleared.problems.length > 0, cleared: cleared.completedMinutes, moved: moved.completedMinutes };
    },
    'step.data.items is not iterable', { reason: true, cleared: null, moved: 226 });
}

// ── 8. 設備匯出 ──
const [keep, move] = baseline.options;
gap('8 設備匯出要列出 8 台機台、2 支手臂與解算後的停靠位',
  () => {
    const moved = runTool('move_module', draft(), { id: 'CNC-R02', dock: 'B' }).change.layout;
    const rows = l => equipment(l).map(({ id, dock }) => [id, dock]).sort();
    return { shipped: rows(layout), moved: rows(moved) };
  },
  { shipped: withoutDocks(keep), moved: withoutDocks(move) },
  { shipped: docksOf(keep), moved: docksOf(move) });
function docksOf({ devices }) { return devices.map(d => [d.id, d.dock]).sort(); }
function withoutDocks({ devices }) { return devices.filter(d => d.type !== 'robot').map(d => [d.id, null]).sort(); }

test('移機改善以 tick 計：同一套路由下是 20.025 分鐘', () => {
  assert.deepEqual([keep.completedTick, move.completedTick, baseline.legacy.completedTick], [NETWORK, MOVED, LEGACY]);
  assert.equal(((NETWORK - MOVED) / 600).toFixed(3), '20.025');
});
