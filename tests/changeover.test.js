// P2-8：三單連續展示與換線紀錄。用工具腳本代替 Hermes，在 Node 裡跑完三單（真的 Hermes 在 P2-live）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { runTool } from '../src/agent-tools.js';
import { applyPlan } from '../src/application/plan-apply.js';
import { SHOWCASE_SCRIPTS, changeoverTimes, createShowcase, planningMessage, showcaseProblem } from '../src/changeover.js';
import { defaultResources } from '../src/factory-layout.js';
import { mark } from '../src/hermes-timing.js';
import { pickOption, planId } from '../src/plan-options.js';
import { applyDraft, discardDraft, draftChanges, editDraft, restorePlan, runLayout, switchOrder } from '../src/plan-state.js';
import { MemoryStorage } from './memory-storage.js';

// app.js 的替身：草稿、方案表與規劃者都用 plan-state 與 agent-tools 的真東西，只是沒有畫面。
// 正式批次用 w.batch 代替驅動端：套用後建一批（第 1 版派工已確認），w.finish() 讓它完成
function world({ storage = new MemoryStorage(), plan: start } = {}) {
  let n = 0, now = 0;
  const w = { plan: start ?? restorePlan(null, { newId: () => `draft-${++n}`, now: new Date(0) }),
    comparison: null, batch: null, runs: 0, produced: 0, busy: false, asked: [], ready: [], stale: [], storage };
  const newId = () => `draft-${++n}`;
  w.host = {
    beginOrder(orderId, { reset }) {
      w.plan = switchOrder(w.plan, orderId, { resources: reset ? defaultResources() : w.plan.applied.resources, newId });
    },
    ask(orderId) { const request = `req-${w.asked.length + 1}`; w.asked.push({ orderId, request }); return { request }; },
    pick(index) {
      const out = pickOption(w.plan.draft, w.comparison, index);
      if (out.error) return out.error;
      w.plan = editDraft(w.plan, out.change);
      return null;
    },
    status() {
      const dirty = draftChanges(w.plan).length > 0;
      return { dirty, busy: w.busy, planning: false, draft: w.plan.draft, appliedOrder: w.plan.applied.orderId, batch: w.batch,
        problems: dirty ? runLayout(w.plan.draft.layout, w.plan.draft.orderId, w.plan.draft.resources).problems : [],
        comparison: w.comparison && { ...w.comparison, fresh: w.comparison.planId === planId(w.plan.draft) } };
    },
    produce() { w.produced++; },
    switchCheck: () => ({ runId: w.batch.id }),
    injectStale(runId) { w.stale.push(runId); return Promise.resolve({ runId, progressChanges: 0, oldViewable: true }); },
    ready(request) { w.ready.push(request); },
  };
  w.setClock = t => { now = t; };
  w.showcase = createShowcase({ storage, host: w.host, clock: () => now, newId: () => 'show-1' });
  // 規劃者：照工具腳本呼叫工具，寫入走 editDraft，比較交給方案表，最後回報答完
  w.plan_ = (outcome = { phase: 'done' }) => {
    const { orderId, request } = w.asked.at(-1);
    for (const [name, args] of SHOWCASE_SCRIPTS[orderId]) {
      const out = runTool(name, { ...w.plan.draft, base: w.plan.applied.layout, showcase: true }, args);
      assert.ok(out.ok, `${name}：${out.text.split('\n')[0]}`);
      if (out.change) w.plan = editDraft(w.plan, out.change);
      if (out.comparison) w.comparison = out.comparison;
    }
    w.showcase.settled(request, outcome);
  };
  // 正式套用入口：和 app.js 的套用按鈕同一個
  w.tryApply = () => applyPlan(w.plan, { showcase: w.showcase, commit: out => { w.plan = out.plan; } });
  // 套用成功：app 建一批、MES 確認第 1 版，再告訴展示這一單是哪一批
  w.apply = ({ published = 1 } = {}) => {
    const out = w.tryApply();
    assert.equal(out.problems, undefined, String(out.problems));
    w.batch = { id: `run-${++w.runs}`, orderId: w.plan.applied.orderId, status: 'ready', published, cameras: true, screens: true };
    w.showcase.bound(w.batch.id, w.batch.orderId);
    return out.result;
  };
  w.finish = (status = 'completed') => { w.batch = { ...w.batch, status }; w.showcase.tick(); };
  return w;
}

test('the tool scripts plan, apply and replay the three orders with one confirmation each', () => {
  const w = world(), { showcase } = w;
  w.setClock(1000); showcase.start();
  assert.deepEqual(w.asked, [{ orderId: 'SO-001', request: 'req-1' }]);
  assert.match(planningMessage(0), /SO-001 手機外殼模具工件 6 件，交期 240 分鐘.*先 clear_layout/);
  assert.equal(w.plan.draft.orderId, 'SO-001');

  w.setClock(4000); w.plan_();
  assert.equal(showcase.state.phase, 'confirm'); // 推薦就是建好的草稿：不用預選
  assert.deepEqual(w.ready, ['req-1']);
  w.setClock(5000);
  const first = w.apply();
  assert.deepEqual([first.run.stats.piecesDone, first.run.stats.processCompletions, first.run.stats.completedAtMinutes.toFixed(1)], [6, 42, '242.6']);
  assert.equal(showcase.state.phase, 'producing');

  // 批次完成才帶下一單
  showcase.tick();
  assert.equal(w.asked.length, 1);
  w.setClock(9000); w.finish();
  assert.deepEqual(w.asked.at(-1), { orderId: 'SO-002', request: 'req-2' });
  assert.deepEqual([w.plan.draft.orderId, w.plan.applied.orderId], ['SO-002', 'SO-001']);
  assert.match(planningMessage(1), /前一批 SO-001 已經完成，請換線/);

  // SO-002：展示限定剔掉只退回兩台與不改動的方案，預選退回四台專用機
  w.setClock(12000); w.plan_();
  const rows = Object.fromEntries(w.comparison.rows.map(r => [r.label, r]));
  assert.equal(rows['退回線割、特徵加工、放電、精加工'].recommended, true);
  assert.match(rows['只退回線割與放電'].problems[0], /展示限定：SO-002 用不到CNC 特徵加工、CNC 精加工/);
  assert.match(rows['不改動（沿用正式布局）'].problems[0], /展示限定/);
  assert.equal(showcase.state.phase, 'planning'); // 選用的方案播完動畫才算可確認
  w.setClock(12500); showcase.tick();
  assert.equal(showcase.state.phase, 'confirm');
  w.setClock(14000);
  const second = w.apply();
  assert.deepEqual([second.run.stats.piecesDone, second.run.stats.processCompletions], [6, 18]);

  w.setClock(20000); w.finish();
  w.setClock(21000); w.plan_(); showcase.tick();
  assert.equal(showcase.state.phase, 'confirm');
  w.setClock(21500);
  const third = w.apply();
  assert.deepEqual([third.run.stats.piecesDone, third.run.stats.processCompletions], [4, 24]);
  w.setClock(25000); w.finish();
  assert.equal(showcase.state.phase, 'finished');
  assert.deepEqual(w.asked.map(a => a.orderId), ['SO-001', 'SO-002', 'SO-003']); // 每單一個新的請求

  // 換線紀錄：首段退回 4 類專用機，次段調回 3 類，共用站沿用 3/3，庫存總數不變
  const [, toSimple, toCore] = showcase.state.records;
  assert.deepEqual(toSimple.returned.map(r => r.type).sort(), ['edm', 'feature', 'finish', 'wire']);
  assert.deepEqual(toSimple.deployed, []);
  assert.deepEqual(toSimple.retention, { kept: 3, of: 7 });
  assert.deepEqual(toSimple.shared, ['rough', 'grind', 'cmm']);
  assert.deepEqual(toSimple.ids.removed.sort(), ['CNC-FEAT-01', 'CNC-FIN-01', 'EDM-01', 'WIRE-01']);
  assert.deepEqual(toCore.deployed.map(r => r.type).sort(), ['edm', 'finish', 'wire']);
  assert.deepEqual(toCore.returned, []);
  assert.deepEqual(toCore.retention, { kept: 3, of: 3 });
  assert.deepEqual(toCore.shared, ['rough', 'grind', 'cmm']);
  assert.deepEqual([toSimple.stockDelta, toCore.stockDelta], [[], []]);
  assert.ok(toSimple.motionSeconds > 0 && toSimple.motionSeconds <= 15);
  assert.deepEqual(showcase.state.records.map(r => [r.to, r.batch.pieces, r.batch.operations]),
    [['SO-001', 6, 42], ['SO-002', 6, 18], ['SO-003', 4, 24]]);

  // 計時：前批完成到方案可確認，等使用者確認的時間另列、不計入總耗時
  const instant = { layout: 0, cameras: 0, dispatched: 0, screens: 0 };
  assert.deepEqual(showcase.times(1), { planning: 3500, waiting: 1500, applying: 0, ready: instant, total: 3500, gross: 5000, done: true });
  assert.deepEqual(showcase.times(2), { planning: 1000, waiting: 500, applying: 0, ready: instant, total: 1000, gross: 1500, done: true });
  // 驗收匯出用：每單確認一次、切到新批那一刻的核對、換線後對前一批注入的遲到回應（第一單沒有前一批）
  assert.deepEqual(showcase.state.records.map(r => [r.confirms, r.switch.runId]), [[1, 'run-1'], [1, 'run-2'], [1, 'run-3']]);
  assert.deepEqual(w.stale, ['run-1', 'run-2']);
  assert.equal(showcase.times(0).planning, 3000); // 初次建線從按下開始算
});

test('the changeover timer keeps its start through a reload, a repeated settle and later tool calls', () => {
  const storage = new MemoryStorage(), w = world({ storage });
  w.setClock(1000); w.showcase.start();
  w.setClock(2000); w.plan_(); w.setClock(2500); w.apply();
  w.setClock(10000); w.finish(); // 前批完成在 10000

  // 重新整理：同一個 storage 開新的控制器，計時接著算
  const reloaded = createShowcase({ storage, host: w.host, clock: () => 13000 });
  assert.equal(reloaded.state.phase, 'planning');
  assert.equal(reloaded.times(1, 13000).planning, 3000);
  // 下一個工具呼叫的時間點不會把起點往後推
  mark(reloaded.state.timeline, 'tool_received', reloaded.key(1), 12500, 'call-2');
  reloaded.tick();
  assert.equal(reloaded.times(1, 14000).planning, 4000);
  assert.deepEqual(changeoverTimes(reloaded.state.timeline, reloaded.key(1)),
    { planning: null, waiting: null, applying: null, ready: { layout: null, cameras: null, dispatched: null, screens: null },
      total: null, gross: null, done: false });

  // 重整前 Hermes 已經答完：resume 補看結果，同一個結果報兩次只算一次
  w.showcase = reloaded;
  const { orderId, request } = w.asked.at(-1);
  for (const [name, args] of SHOWCASE_SCRIPTS[orderId]) {
    const out = runTool(name, { ...w.plan.draft, base: w.plan.applied.layout, showcase: true }, args);
    if (out.comparison) w.comparison = out.comparison;
  }
  reloaded.resume({ request, phase: 'done' });
  reloaded.settled(request, { phase: 'done' });
  reloaded.tick();
  assert.equal(reloaded.state.phase, 'confirm');
  assert.deepEqual(w.ready, ['req-1', 'req-2']);
});

test('a failed plan or a discarded draft pauses the showcase with the reason; retry starts the order again from the applied layout', () => {
  const w = world(), { showcase } = w;
  w.setClock(0); showcase.start();
  w.setClock(2000); w.showcase.settled('req-1', { phase: 'error', error: 'model timeout' });
  assert.deepEqual([showcase.state.phase, showcase.state.reason], ['paused', 'Hermes 沒有完成規劃（出錯：model timeout）']);
  showcase.tick();
  assert.equal(w.asked.length, 1); // 暫停時不自動跳單或重送

  w.setClock(5000); showcase.retry();
  assert.deepEqual(w.asked.at(-1), { orderId: 'SO-001', request: 'req-2' });
  w.showcase.settled('req-1', { phase: 'done' }); // 舊請求遲到的結果不算
  assert.equal(showcase.state.phase, 'planning');
  w.setClock(7000); w.plan_();
  assert.equal(showcase.state.phase, 'confirm');
  assert.equal(showcase.times(0).planning, 7000); // 暫停與重新規劃都算在這次換線裡，起點不變
  w.plan = discardDraft(w.plan, () => 'draft-x');
  showcase.discarded();
  assert.match(showcase.state.reason, /方案已捨棄/);

  // Hermes 答完卻沒比較方案、也沒改草稿：說沒給方案
  showcase.retry();
  w.showcase.settled('req-3', { phase: 'done' });
  assert.deepEqual([showcase.state.phase, showcase.state.reason], ['paused', 'Hermes 沒有給方案：草稿和正式布局相同']);
  // 驗證失敗：草稿接不起來時說原因，不給確認
  showcase.retry();
  const noGrinder = w.plan.draft.layout.modules.filter(r => r.id !== 'GRIND-01');
  w.plan = editDraft(w.plan, { layout: { ...w.plan.draft.layout, modules: noGrinder } });
  w.showcase.settled('req-4', { phase: 'done' });
  assert.match(showcase.state.reason, /^驗證失敗：.*平面研磨/);
});

// 12-24 真 Hermes T09 重錄：全新存檔時正式布局是 SO-001 出廠布局，Hermes 從空場建的線沒比較快，
// 推薦落在比較時自動列入的「不改動（沿用正式布局）」。這是規劃結果，要能確認、用現有布局建批，不能說沒給方案
test('the first order can be confirmed on the applied layout when the planner compares and recommends keeping it', () => {
  const w = world(), { showcase } = w, shipped = w.plan.applied.layout;
  w.setClock(1000); showcase.start();
  const { request } = w.asked.at(-1);
  // 照建線腳本從空場建線，但唯一列出的方案少一台磨床、不可行，推薦就只剩沿用正式布局
  const calls = [...SHOWCASE_SCRIPTS['SO-001'].slice(0, -1),
    ['compare_options', { options: [{ label: '少一台平面研磨', edits: [{ name: 'remove_module', arguments: { ids: ['GRIND-01'] } }] }] }]];
  for (const [name, args] of calls) {
    const out = runTool(name, { ...w.plan.draft, base: w.plan.applied.layout, showcase: true }, args);
    assert.ok(out.ok, `${name}：${out.text.split('\n')[0]}`);
    if (out.change) w.plan = editDraft(w.plan, out.change);
    if (out.comparison) w.comparison = out.comparison;
  }
  assert.ok(draftChanges(w.plan).length > 0);
  w.setClock(4000); showcase.settled(request, { phase: 'done' }); // 預選推薦：草稿換回正式布局
  showcase.tick();
  assert.deepEqual(draftChanges(w.plan), []);
  assert.deepEqual([showcase.state.phase, showcase.state.reason], ['confirm', null]);
  assert.deepEqual(w.ready, [request]);
  w.setClock(5000); w.apply();
  assert.equal(showcase.state.phase, 'producing');
  assert.deepEqual(w.plan.applied.layout, shipped);
  assert.deepEqual([showcase.state.records[0].confirms, showcase.times(0).planning], [1, 3000]);
});

test('switching the order makes a new draft from the applied layout; applying moves the applied order, discarding keeps it', () => {
  const start = restorePlan(null, { newId: () => 'draft-1', now: new Date(0) });
  const next = switchOrder(start, 'SO-002', { newId: () => 'draft-2' });
  assert.deepEqual([next.draft.id, next.draft.revision, next.draft.orderId, next.applied.orderId], ['draft-2', 0, 'SO-002', 'SO-001']);
  assert.deepEqual(draftChanges(next), ['訂單 SO-001 → SO-002']);
  assert.deepEqual(restorePlan(JSON.stringify(next)), next); // 重新整理還在
  assert.equal(discardDraft(next, () => 'draft-3').draft.orderId, 'SO-001');
  const { plan } = applyDraft(next, { now: new Date(0) });
  assert.deepEqual([plan.applied.orderId, plan.applied.recipeVersion], ['SO-002', '1.0-synthetic']);
  assert.deepEqual(draftChanges(plan), []);
  assert.deepEqual(restorePlan(JSON.stringify(plan)).applied.orderId, 'SO-002');
});

// CR-04：附錄 B 改走正式入口。套用被擋下時正式布局、計時、換線紀錄都不動
function frozen(w) {
  return JSON.stringify([w.plan.applied, w.showcase.state.timeline, w.showcase.state.records, w.showcase.state.phase]);
}
function firstOrderDone(w) {
  w.setClock(1000); w.showcase.start();
  w.setClock(2000); w.plan_();
  w.setClock(3000); w.apply();
  w.setClock(4000); w.finish();
  assert.deepEqual([w.showcase.state.phase, w.plan.draft.orderId], ['planning', 'SO-002']);
}

test('CR-04: while the next order is still planning, the apply entry changes nothing even though the draft would run', () => {
  const w = world(); firstOrderDone(w);
  assert.match(showcaseProblem(w.plan.draft.layout, 'SO-002'), /展示限定/); // 附錄 B：場上還留著四台專用機
  const before = frozen(w);
  const out = w.tryApply();
  assert.match(out.problems[0], /規劃還沒結束/);
  assert.equal(frozen(w), before);
  assert.equal(w.plan.applied.orderId, 'SO-001');
  assert.equal(w.showcase.state.records.length, 1);
  assert.equal(w.showcase.times(1, 5000).done, false);

  // 生產中的這一單也不能被換掉
  w.plan_(); w.showcase.tick(); w.apply();
  assert.equal(w.showcase.state.phase, 'producing');
  w.plan = editDraft(w.plan, { resources: { ...w.plan.draft.resources, prices: { ...w.plan.draft.resources.prices } } });
  const producing = frozen(w);
  assert.match(w.tryApply().problems[0], /SO-002 的批次還沒完成/);
  assert.equal(frozen(w), producing);
});

test('CR-04: editing the draft after confirm voids the confirmation until it is checked again', () => {
  const w = world(); firstOrderDone(w);
  w.plan_(); w.showcase.tick();
  assert.equal(w.showcase.state.phase, 'confirm');
  const confirmed = w.plan.draft.revision;

  // 改單價（仍可套用）：確認失效，重新檢查後以新版號回到 confirm
  w.plan = editDraft(w.plan, { resources: { ...w.plan.draft.resources, prices: { ...w.plan.draft.resources.prices, rough: 1 } } });
  const before = frozen(w);
  assert.match(w.tryApply().problems[0], /確認後草稿又改了/);
  assert.equal(frozen(w), before);
  w.showcase.tick();
  assert.equal(w.showcase.state.phase, 'confirm');
  assert.equal(w.showcase.state.confirmed.revision, confirmed + 1);
  assert.deepEqual(w.ready, ['req-1', 'req-2']); // 方案可確認只記一次

  // 把線割機放回來：違反展示限定，重新檢查後暫停，套用照樣擋
  const out = runTool('place_machines', { ...w.plan.draft, base: w.plan.applied.layout }, { machines: [{ type: 'wire', dock: 'SPUR-07' }] });
  assert.ok(out.ok, out.text);
  w.plan = editDraft(w.plan, out.change);
  w.showcase.tick();
  assert.equal(w.showcase.state.phase, 'paused');
  assert.match(w.showcase.state.reason, /展示限定：SO-002 用不到線切割機/);
  const paused = frozen(w);
  assert.match(w.tryApply().problems[0], /展示限定/);
  assert.equal(frozen(w), paused);

  // 暫停後手動改回去：重新驗證通過就能套用
  w.busy = true;
  assert.match(w.tryApply().problems[0], /動畫/);
  w.busy = false;
  const back = runTool('remove_module', { ...w.plan.draft, base: w.plan.applied.layout }, { ids: ['WIRE-01', 'WIRE-02'].filter(id => w.plan.draft.layout.modules.some(r => r.id === id)) });
  assert.ok(back.ok, back.text);
  w.plan = editDraft(w.plan, back.change);
  w.apply();
  assert.deepEqual([w.showcase.state.phase, w.plan.applied.orderId, w.showcase.state.records[1].to], ['producing', 'SO-002', 'SO-002']);
});

test('CR-04: outside the showcase an order may still keep idle machines', () => {
  const w = world();
  w.plan = switchOrder(w.plan, 'SO-002', { newId: () => 'draft-x' });
  assert.match(showcaseProblem(w.plan.draft.layout, 'SO-002'), /展示限定/);
  const alone = applyPlan(w.plan, {});
  assert.deepEqual([alone.problems, alone.plan.applied.orderId], [undefined, 'SO-002']);

  // 展示按了結束之後也一樣
  firstOrderDone(w);
  w.showcase.stop();
  const out = w.tryApply();
  assert.deepEqual([out.problems, w.plan.applied.orderId], [undefined, 'SO-002']);
});

test('P4-5: the next order waits for this order\'s own batch to complete; it can produce once the layout, the cameras, MES version 1 and the board and Gantt chart are all switched', () => {
  const w = world(), { showcase } = w;
  w.setClock(1000); showcase.start();
  w.setClock(2000); w.plan_();
  // 前一次展示留下的 SO-001 批次已經完成：還沒綁定新批之前不能當成這一單完成
  w.batch = { id: 'old', orderId: 'SO-001', status: 'completed', published: 1, cameras: true, screens: true };
  w.setClock(3000);
  const out = w.tryApply();
  assert.equal(out.problems, undefined);
  assert.equal(w.produced, 1, '套用後請 app 在批次就緒時開始生產');
  showcase.tick();
  assert.deepEqual([showcase.state.phase, w.asked.length], ['producing', 1]);
  // 新批建好但第 1 版還沒確認：還不算可生產
  w.batch = { id: 'run-new', orderId: 'SO-001', status: 'ready', published: 0, cameras: false, screens: false };
  showcase.bound('run-new', 'SO-001');
  assert.equal(showcase.times(0, 4000).done, false);
  // 派工確認了但辨識相機還在試拍（P4-3）：也還不算可生產
  w.setClock(4500); w.batch = { ...w.batch, published: 1 }; showcase.tick();
  assert.equal(showcase.times(0, 4500).done, false);
  w.setClock(4800); w.batch = { ...w.batch, cameras: true }; showcase.tick();
  assert.equal(showcase.times(0, 4800).done, false, '看板與甘特圖還沒切到新批');
  assert.equal(showcase.state.records[0].switch, undefined);
  // 開始生產、看板與甘特圖切到新批（P4-5）：四項裡最後一個，套用至可生產記在它的時間
  w.setClock(5200); w.batch = { ...w.batch, status: 'running', screens: true }; showcase.tick();
  w.setClock(9000); showcase.tick();
  assert.equal(showcase.times(0).applying, 2200, '確認套用到四項中最晚的那個，不是之後再看到的時間');
  assert.deepEqual(showcase.times(0).ready, { layout: 0, cameras: 1800, dispatched: 1500, screens: 2200 });
  assert.deepEqual(showcase.state.records[0].switch, { runId: 'run-new' }, '切到新批那一刻記一次核對');
  assert.equal(showcase.state.records[0].runId, 'run-new');
  // 停線不跳單；終止就暫停
  w.batch = { ...w.batch, status: 'stopped' }; showcase.tick();
  assert.equal(showcase.state.phase, 'producing');
  w.finish('terminated');
  assert.equal(showcase.state.phase, 'paused');
  assert.match(showcase.state.reason, /run-new 已終止/);
  assert.equal(w.asked.length, 1);
});

test('P3-3: a batch in production or stopped blocks applying any layout, showcase or not', () => {
  const w = world();
  const production = { applyBlock: () => '正式批次 run-1 停線中，恢復完成或終止後才能套用' };
  w.plan = switchOrder(w.plan, 'SO-002', { newId: () => 'd' });
  const out = applyPlan(w.plan, { production, commit: () => assert.fail('不能套用') });
  assert.match(out.problems[0], /停線中/);
  assert.equal(out.plan.applied.orderId, 'SO-001');
});

// CR-07（T09 沒過的情況）：瀏覽器存檔失敗後重新整理，草稿讀回比展示用過的舊版。展示不能把舊版當成方案再確認，
// 要暫停請使用者重新規劃；重新規劃換新草稿之前，留下來的舊草稿都不能套用
const LOST_BLOCK = '三單展示：這份草稿少了規劃時寫入的改動，按「重新規劃」重來這一單';
const removeFour = w => {
  const out = runTool('remove_module', { ...w.plan.draft, base: w.plan.applied.layout }, { ids: ['WIRE-01', 'CNC-FEAT-01', 'EDM-01', 'CNC-FIN-01'] });
  assert.ok(out.ok, out.text);
  w.plan = editDraft(w.plan, out.change);
};
const reload = (w, storage, saved) => {
  w.plan = saved; // localStorage 停在存檔失敗前的那一版
  w.showcase = createShowcase({ storage, host: w.host, clock: () => 5000 });
};

test('CR-07: a reload that loses the confirmed draft pauses for a new plan instead of confirming the older draft', () => {
  const storage = new MemoryStorage(), w = world({ storage }); firstOrderDone(w);
  const { request } = w.asked.at(-1);
  // Hermes 退回四台專用機（r1）再改單價（r2），r2 那次存檔失敗；Hermes 答完，展示確認 r2
  removeFour(w);
  const saved = w.plan;
  w.plan = editDraft(w.plan, { resources: { ...w.plan.draft.resources, prices: { ...w.plan.draft.resources.prices, rough: 1 } } });
  w.showcase.settled(request, { phase: 'done' });
  assert.deepEqual([w.showcase.state.phase, w.showcase.state.confirmed.revision], ['confirm', 2]);

  reload(w, storage, saved);
  w.showcase.tick();
  assert.deepEqual([w.showcase.state.phase, w.showcase.state.reason],
    ['paused', '草稿沒有存下來：展示用的是 r2，重新整理後草稿是 r1，按「重新規劃」重來這一單']);
  const before = frozen(w);
  assert.deepEqual(w.tryApply().problems, [LOST_BLOCK]);
  w.showcase.tick();
  assert.equal(frozen(w), before);

  // 重新規劃：換新草稿、重新請規劃者，之後照常確認與套用
  w.showcase.retry();
  assert.notEqual(w.plan.draft.id, saved.draft.id);
  w.plan_(); w.showcase.tick();
  assert.equal(w.showcase.state.phase, 'confirm');
  w.apply();
  assert.deepEqual([w.showcase.state.phase, w.plan.applied.orderId, w.showcase.state.records[1].confirms], ['producing', 'SO-002', 1]);
});

test('CR-07: a lost Hermes run or a lost preset pick leaves a draft the showcase will not apply', () => {
  // Hermes 還在跑時重新整理，收據比草稿新：判 lost，草稿 r1 本身能跑也不能套用
  const storage = new MemoryStorage(), w = world({ storage }); firstOrderDone(w);
  const { request } = w.asked.at(-1);
  removeFour(w);
  reload(w, storage, w.plan);
  w.showcase.resume({ request, phase: 'lost', error: '草稿沒有存下來：Hermes 改到 r2，重新整理後草稿是 r1，請重新規劃' });
  assert.deepEqual([w.showcase.state.phase, w.showcase.state.reason],
    ['paused', 'Hermes 沒有完成規劃（無法續傳：草稿沒有存下來：Hermes 改到 r2，重新整理後草稿是 r1，請重新規劃）']);
  assert.deepEqual(w.tryApply().problems, [LOST_BLOCK]);
  assert.equal(w.plan.applied.orderId, 'SO-001');

  // 展示預選推薦方案（r1）後、動畫還沒播完就重新整理，選用那次沒存下來
  const storage2 = new MemoryStorage(), v = world({ storage: storage2 }); firstOrderDone(v);
  const start = v.plan;
  v.plan_();
  assert.deepEqual([v.showcase.state.phase, v.showcase.state.settled, v.plan.draft.revision], ['planning', true, 1]);
  reload(v, storage2, start);
  v.showcase.tick();
  assert.deepEqual([v.showcase.state.phase, v.showcase.state.reason],
    ['paused', '草稿沒有存下來：展示用的是 r1，重新整理後草稿是 r0，按「重新規劃」重來這一單']);
  assert.deepEqual(v.tryApply().problems, [LOST_BLOCK]);
});
