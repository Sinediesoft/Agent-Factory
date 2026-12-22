// Hermes 的 factory 工具（P2-4）：輸入草稿與參數，回傳結果與要寫回草稿的改動。只做領域操作，
// 不碰畫面、storage 或 Hermes 的上下文；去重、版號與送回在 hermes-tools.js。
//
// draft：plan-state.js 的 Draft { id, revision, orderId, layout, resources }，這裡不改它。
// runTool 回 Outcome { ok, text, data, change?, comparison? }。change 是 editDraft 的參數，只有成功的寫入工具會給；
// comparison 是 compare_options 給方案表的試算（含每個方案的布局），不送給 Hermes。
// draft.base（選填）：規劃起點的布局，compare_options 的改動數以它為基準。
// draft.showcase（選填）：三單連續展示中。compare_options 先剔掉場上留著當單用不到機型的方案（展示限定），再排序。
// 寫入工具在草稿副本上逐項做，全部成功才給 change；任一項失敗就不給，data.items 列出每一項的結果。
// 參數一律用停靠位代碼、模組 ID 與軌道接面（get_layout 的 openPorts），不收座標。
import { showcaseProblem } from './changeover.js';
import { DEMO, ORDERS, ROUTING, secondsToTicks, ticksToSeconds } from './config.js';
import {
  catalog, dockPose, factoryConfig, fixedRailIds, groupOf, inspectModule, layoutSnapshot, nextModule,
  placedCounts, railJoint, railPosesAt, resourceIssues, unitLabel,
} from './factory-layout.js';
import { layoutDiff } from './layout-diff.js';
import { planId, rankOptions } from './plan-options.js';
import { runLayout } from './plan-state.js';
import { initialRails } from './rail-modules.js';

class ToolInputError extends Error {}
const fail = message => { throw new ToolInputError(message); };
const list = (value, name, max = 40) => {
  if (!Array.isArray(value) || !value.length) fail(`${name} 要是至少一項的陣列`);
  if (value.length > max) fail(`${name} 一次最多 ${max} 項`);
  return value;
};
const label = type => catalog[type].label;
const count = (n, type) => `${n} ${unitLabel(type)}`;
const minutes = n => n == null ? null : Math.round(n * 10) / 10;
const withJson = (text, data) => `${text}\n完整資料（JSON）：${JSON.stringify(data)}`;
const order = draft => ORDERS[draft.orderId];

// ── 擺放：每個函式在 layout 上放一個（或一組）模組，成功回 { layout, result }，失敗丟 ToolInputError ──

function checkStock(layout, resources, type) {
  const left = resources.stock[type] - placedCounts(layout)[type];
  if (left < 1) fail(`${label(type)} 可用 0 ${unitLabel(type)}（庫存 ${count(resources.stock[type], type)}，已全部配置）`);
}
function settle(layout, row, pose, floor) {
  const placement = inspectModule(layout, row, pose, floor);
  if (!placement.valid) fail(placement.message);
  const next = { ...row, pose: { ...placement.pose } };
  const exists = layout.modules.some(r => r.id === row.id);
  return {
    version: 2,
    modules: exists ? layout.modules.map(r => r.id === row.id ? next : r) : [...layout.modules, next],
    preferred: groupOf(row) === 'machine' && placement.socket ? { ...layout.preferred, [row.type]: row.id } : layout.preferred,
  };
}
function atDock(layout, resources, row, dock) {
  if (typeof dock !== 'string') fail('dock 要是停靠位代碼，例如 "B" 或 "SPUR-03"');
  const { pose, error } = dockPose(layout, row, dock);
  if (error) fail(error);
  return settle(layout, row, pose, resources.floor);
}
const railShapeTypes = ['straight', 'curve', 'ring', 'junction', 'dock'];
function jointOf(layout, attach) {
  if (!attach || typeof attach !== 'object') fail('attach 要是 { rail, port } 或 { stop }');
  if (attach.stop !== undefined) {
    const joint = railJoint(layout, { stop: attach.stop });
    return joint ?? fail(`沒有交接台 ${attach.stop}`);
  }
  if (!Number.isInteger(attach.port)) fail('attach.port 要是整數（get_layout 的 openPorts）');
  return railJoint(layout, attach) ?? fail(`${attach.rail} 沒有第 ${attach.port} 個接面`);
}
// 一段軌道接在 joint 上，取排序第一個通過檢查的擺法
function railAt(layout, resources, row, joint, turn = null) {
  if (turn !== null && ![0, 1, 2, 3].includes(turn)) fail('turn 要是 0～3（每格 90°）');
  const [best] = railPosesAt(layout, row, joint, turn, resources.floor);
  if (!best?.valid) fail(best ? best.message : `${label(row.type)}沒有停靠位可以接在這裡`);
  return settle(layout, row, best.pose, resources.floor);
}
const railRow = (layout, id) => layoutSnapshot(layout).modules.find(m => m.id === id);
const railResult = (layout, id) => { const m = railRow(layout, id); return { id, type: m.type, x: m.x, z: m.z, turn: m.turn, openPorts: m.openPorts }; };

function placePiece(layout, resources, piece) {
  if (!railShapeTypes.includes(piece?.shape)) fail(`shape 要是 ${railShapeTypes.join('、')} 之一`);
  checkStock(layout, resources, piece.shape);
  const row = nextModule(layout, piece.shape);
  const next = railAt(layout, resources, row, jointOf(layout, piece.attach), piece.turn ?? null);
  const stop = next.modules.at(-1).type === 'dock' ? row.id : null;
  return { layout: next, result: { pieces: [railResult(next, row.id)], docks: stop ? [stop] : [] } };
}
// 區域樣板（D3）：一個區內環軌接在 attach 上，環軌其他接面接 docks 段停靠支軌（先放對面，再放兩側）。
// junction: true 時先放一個分歧轉盤（從它的一端接上 attach），環軌接在轉盤支臂上，轉盤另一端留給下一個樣板。
// 每種擺法都試，取第一個放得下全部停靠支軌的。
function placeZoneHub(layout, resources, { attach, docks, junction = false }) {
  if (!Number.isInteger(docks) || docks < 1 || docks > 3) fail('docks 要是 1～3');
  if (typeof junction !== 'boolean') fail('junction 要是 true 或 false');
  for (const [type, n] of [['junction', Number(junction)], ['ring', 1], ['dock', docks]]) {
    const left = resources.stock[type] - placedCounts(layout)[type];
    if (left < n) fail(`區域樣板要 ${label(type)} ${count(n, type)}，可用 ${count(left, type)}`);
  }
  const joint = jointOf(layout, attach);
  const hub = junction && nextModule(layout, 'junction');
  const starts = hub ? railPosesAt(layout, hub, joint, null, resources.floor).filter(o => o.valid && o.from < 2) : [null];
  let reason = hub ? '分歧轉盤接不上這個接面' : '環軌接不上這個接面';
  for (const start of starts) {
    try {
      let next = hub ? settle(layout, hub, start.pose, resources.floor) : layout;
      const at = hub ? railJoint(next, { rail: hub.id, port: 2 }) : joint, ring = nextModule(next, 'ring');
      next = railAt(next, resources, ring, at);
      const far = q => -Math.hypot(q.x - at.p[0], q.z - at.p[1]);
      const spurs = [];
      for (const port of railRow(next, ring.id).openPorts.sort((a, b) => far(a) - far(b))) {
        if (spurs.length === docks) break;
        const spur = nextModule(next, 'dock');
        try { next = railAt(next, resources, spur, railJoint(next, { rail: ring.id, port: port.port })); spurs.push(spur.id); } catch (error) {
          if (!(error instanceof ToolInputError)) throw error; // 這個接面放不下，換下一個
        }
      }
      if (spurs.length < docks) { reason = `環軌只放得下 ${spurs.length} 段停靠支軌`; continue; }
      const placed = [hub?.id, ring.id, ...spurs].filter(Boolean);
      return { layout: next, result: { pieces: placed.map(id => railResult(next, id)), docks: spurs,
        ...(hub && { trunk: { rail: hub.id, port: 1 - start.from } }) } };
    } catch (error) {
      if (!(error instanceof ToolInputError)) throw error;
      reason = error.message;
    }
  }
  fail(reason);
}

// ── 寫入工具的共同流程：逐項在副本上做，全部成功才寫回 ──

function writeEach(draft, items, place, describe) {
  let layout = draft.layout, failed = 0;
  const results = items.map((item, index) => {
    try {
      const out = place(layout, draft.resources, item);
      layout = out.layout;
      return { index, ok: true, ...out.result };
    } catch (error) {
      if (!(error instanceof ToolInputError)) throw error;
      failed += 1;
      return { index, ok: false, error: error.message };
    }
  });
  return finishWrite(draft, layout, results, failed, describe);
}
function finishWrite(draft, layout, items, failed, describe) {
  const lines = items.map(r => `${r.index + 1}. ${r.ok ? describe(r, layout) : '失敗：' + r.error}`);
  if (failed) {
    const data = { written: false, items };
    return { ok: false, text: withJson(`${failed} 項失敗，整批沒有寫入草稿。\n${lines.join('\n')}`, data), data };
  }
  const data = { written: true, items, issues: layoutIssuesFor(draft, layout) };
  return { ok: true, text: withJson(`已寫入草稿（${items.length} 項）。\n${lines.join('\n')}`, data), data, change: { layout } };
}
const layoutIssuesFor = (draft, layout) =>
  [...resourceIssues(layout, draft.resources), ...factoryConfig(layout, order(draft)).layoutIssues];
const networkOf = (layout, draft, id) => {
  const config = factoryConfig(layout, order(draft));
  const docks = config.fixtures[id]?.docks ?? [layoutSnapshot(layout).modules.find(m => m.id === id)?.dock];
  return config.networks.find(n => docks.some(d => n.docks.includes(d)))?.id ?? null;
};

function removeIds(layout, ids) {
  const gone = new Set(ids);
  return { version: 2, modules: layout.modules.filter(r => !gone.has(r.id)),
    preferred: Object.fromEntries(Object.entries(layout.preferred).filter(([, id]) => !gone.has(id))) };
}
function removedText(layout, ids) {
  const byType = {};
  for (const r of layout.modules.filter(r => ids.includes(r.id))) byType[r.type] = (byType[r.type] ?? 0) + 1;
  return { byType, text: Object.entries(byType).map(([type, n]) => `${label(type)} ${count(n, type)}`).join('、') || '沒有' };
}
function clearWhere(draft, keep) {
  const ids = draft.layout.modules.filter(r => !keep(r)).map(r => r.id);
  const { byType, text } = removedText(draft.layout, ids), layout = removeIds(draft.layout, ids);
  const data = { written: true, removed: ids, byType, issues: layoutIssuesFor(draft, layout) };
  return { ok: true, text: withJson(`已從草稿移除 ${ids.length} 個模組：${text}。庫存總數不變。`, data), data, change: { layout } };
}

// 空場地留下的主幹（P2-4 修訂 D2）：固定停靠支軌、主環、六個分歧轉盤、料倉與換爪站的環軌。
// 通用軌段的接點 x+z 奇偶不變，換爪站（偶）與料倉（奇）只靠通用軌段永遠接不起來，所以主環留著。
const backbone = new Set([...fixedRailIds, ...initialRails.filter(r => /^(MAIN|JCT)-/.test(r.id)).map(r => r.id),
  'RING-RAW', 'RING-WIP', 'RING-FG', 'RING-SERVICE']);

// ── 唯讀 ──

function readLayout(draft) {
  const { layout, resources } = draft, data = layoutSnapshot(layout, order(draft));
  data.issues = [...resourceIssues(layout, resources), ...data.issues];
  const n = group => data.modules.filter(m => m.group === group).length;
  const docks = data.emptyDocks.map(d => d.code).join('、') || '無';
  const nets = data.networks.map(x => `${x.id}（手臂 ${x.arms.join('、') || '無'}）`).join('、') || '無';
  return { ok: true, data, text: withJson(`場上 ${data.modules.length} 個模組：機台 ${n('machine')}、手臂 ${n('robot')}、軌道 ${n('rail')}、`
    + `設備 ${n('fixture')}。空停靠位：${docks}。軌道組：${nets}。布局問題：${data.issues.join('、') || '無'}。`, data) };
}
function readResources(draft) {
  const { floor, stock, prices } = draft.resources, placed = placedCounts(draft.layout);
  const types = Object.keys(catalog).map(type => ({ type, label: label(type), unit: unitLabel(type),
    stock: stock[type], placed: placed[type], available: stock[type] - placed[type], price: prices[type] }));
  const data = { floor, types, issues: resourceIssues(draft.layout, draft.resources), priceNote: '示範單價（萬元），只供模擬估價' };
  const short = types.filter(t => t.stock > 0 || t.placed > 0).map(t => `${t.label} ${t.placed}/${t.stock}`).join('、');
  return { ok: true, data, text: withJson(`場地 ${floor.width}×${floor.depth} m。已配置/庫存：${short}。`
    + `問題：${data.issues.join('、') || '無'}。`, data) };
}
function readRecipes(draft) {
  const orders = Object.values(ORDERS).map(o => ({ orderId: o.id, recipeId: o.recipe.id, version: o.recipe.version, code: o.recipe.code,
    title: o.recipe.title, quantity: o.quantity, dueMinutes: o.dueMinutes,
    steps: o.recipe.route.map(step => {
      const type = Object.keys(catalog).find(k => catalog[k].stage === step.id);
      return { id: step.id, title: step.title, machineType: type, machine: label(type), seconds: step.seconds, gripper: step.gripper };
    }) }));
  const data = { current: draft.orderId, orders };
  return { ok: true, data, text: withJson(`目前草稿的訂單：${draft.orderId}。`
    + orders.map(o => `${o.orderId} ${o.title} ${o.quantity} 件、交期 ${o.dueMinutes} 分鐘：${o.steps.map(s => s.title).join('→')}`).join('；'), data) };
}

// 一份布局跑目前訂單：問題清單，或完工、晚交與利用率
function simulate(draftLike) {
  const { problems, run } = runLayout(draftLike.layout, draftLike.orderId, draftLike.resources);
  if (problems.length) return { problems, completedTick: null, completedMinutes: null, lateMinutes: null };
  const total = run.durationTicks || 1, busy = {};
  for (const s of run.spans) {
    const who = s.category === 'process' ? s.station : s.category !== 'wait' ? s.arm : null;
    if (who) busy[who] = (busy[who] ?? 0) + s.end - s.start;
  }
  const share = ids => Object.fromEntries(ids.map(id => [id, Math.round((busy[id] ?? 0) / total * 1000) / 1000]));
  // 準時與先後用整數 tick 判斷，分鐘只給人看。晚不到 0.05 分鐘也要顯示成晚交，不能四捨五入成準時
  const { completedTick } = run.stats, due = ORDERS[draftLike.orderId].dueMinutes;
  const lateTicks = due == null ? null : Math.max(0, completedTick - secondsToTicks(due * 60, run.config));
  const lateMinutes = lateTicks && Math.max(0.1, minutes(ticksToSeconds(lateTicks, run.config) / 60));
  return { problems: [], completedTick, completedMinutes: minutes(run.stats.completedAtMinutes), lateMinutes,
    piecesDone: run.stats.piecesDone, operations: run.stats.processCompletions,
    machineUtilization: share(Object.keys(run.config.stations).filter(id => run.config.stations[id].socket)),
    armUtilization: share(Object.keys(run.config.armStart)) };
}
function runSimulation(draft) {
  const result = simulate(draft), data = { plan_id: planId(draft), orderId: draft.orderId, ...result };
  const text = result.problems.length ? `無法模擬：${result.problems.join('、')}。`
    : `${draft.orderId} 完工 ${result.completedMinutes} 分鐘，${result.lateMinutes ? `晚交 ${result.lateMinutes} 分鐘` : '準時'}，`
      + `${result.piecesDone} 件、${result.operations} 次加工。`;
  return { ok: true, data, text: withJson(text, data) };
}

// ── 比較方案（P2-7）：各自從目前草稿複製一份試算，不改草稿、不改庫存。排名與推薦在 plan-options.js ──
// 改動數與設備差異以規劃起點（draft.base，正式布局）為基準；沒給 base 時用草稿本身。
// Hermes 沒給零改動的方案時，自動加一列「不改動」試算規劃起點，現有配置已準時就不會被漏掉。

function trialOf(draft, option) {
  const purchase = Object.entries(option.purchase ?? {}).map(([type, n]) => {
    if (!Object.hasOwn(catalog, type)) fail(`purchase 沒有 ${type} 這一型`);
    if (!Number.isInteger(n) || n < 1) fail(`purchase.${type} 要是正整數`);
    const price = draft.resources.prices[type];
    return { type, label: label(type), quantity: n, price, subtotal: n * price };
  });
  const stock = { ...draft.resources.stock };
  for (const p of purchase) stock[p.type] += p.quantity;
  let trial = { ...draft, resources: purchase.length ? { ...draft.resources, stock } : draft.resources };
  const newDocks = []; // place_tracks 新接的停靠位代號，Hermes 下一次比較才放得了機台
  for (const [i, edit] of list(option.edits ?? [{ name: 'run_simulation' }], 'edits', 20).entries()) {
    if (edit?.name === 'run_simulation') continue;
    if (!WRITE_TOOLS.has(edit?.name)) fail(`第 ${i + 1} 個改動：${edit?.name} 不是寫入工具`);
    const step = runTool(edit.name, trial, edit.arguments ?? {});
    if (!step.ok) fail(`第 ${i + 1} 個改動 ${edit.name} 失敗：${step.data.items?.filter(x => !x.ok).map(x => x.error).join('、') ?? step.text}`);
    trial = { ...trial, layout: step.change.layout };
    for (const item of step.data.items ?? []) newDocks.push(...(item.docks ?? []));
  }
  return { trial, purchase, newDocks };
}
function measure(base, trial) {
  const was = placedCounts(base), now = placedCounts(trial.layout), diff = layoutDiff(base, trial.layout);
  return { changes: diff.entries.filter(e => e.kind !== 'kept').length,
    equipment: Object.keys(catalog).filter(t => now[t] !== was[t]).map(t => ({ type: t, label: label(t), change: now[t] - was[t] })) };
}
const sameLayout = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const infeasible = (out, problems) => ({ ...out, ok: false, changes: null, equipment: [], purchase: [], purchaseTotal: 0, problems,
  completedTick: null, completedMinutes: null, lateMinutes: null, trial: null, current: false });

// 這次比較的輸入快照：同一份輸入、路由與排程器版本才能重算出同一張表。排程器沒有亂數，所以沒有種子
const inputOf = (draft, base) => ({ orderId: draft.orderId, recipe: { id: order(draft).recipe.id, version: order(draft).recipe.version },
  draft: { id: draft.id, revision: draft.revision }, routingVersion: ROUTING.network, simulator: DEMO.version,
  base, layout: draft.layout, resources: draft.resources });

function compareOptions(draft, { options } = {}) {
  list(options, 'options', 10);
  const base = draft.base ?? draft.layout;
  const restricted = layout => draft.showcase ? showcaseProblem(layout, draft.orderId) : null;
  const rows = options.map((option, index) => {
    const out = { index, label: typeof option?.label === 'string' && option.label ? option.label : `方案 ${index + 1}`,
      plan_id: `${planId(draft)}#${index + 1}` };
    try {
      const { trial, purchase, newDocks } = trialOf(draft, option ?? {}), problem = restricted(trial.layout);
      if (problem) return infeasible(out, [problem]);
      return { ...out, ok: true, ...measure(base, trial), newDocks, purchase, purchaseTotal: purchase.reduce((a, p) => a + p.subtotal, 0),
        ...simulate(trial), trial: { layout: trial.layout, ...(purchase.length && { resources: trial.resources }) },
        current: !purchase.length && sameLayout(trial.layout, draft.layout) };
    } catch (error) {
      if (!(error instanceof ToolInputError)) throw error;
      return infeasible(out, [error.message]);
    }
  });
  if (!rows.some(r => r.ok && !r.purchase.length && r.changes === 0)) {
    const trial = { ...draft, layout: base }, out = { index: rows.length, label: '不改動（沿用正式布局）', plan_id: `${planId(draft)}#0`, implicit: true };
    const problem = restricted(base);
    rows.push(problem ? infeasible(out, [problem]) : { ...out, ok: true,
      changes: 0, equipment: [], purchase: [], purchaseTotal: 0, ...simulate(trial), trial: { layout: base },
      current: sameLayout(base, draft.layout) });
  }
  const { rows: ranked, order, recommendation } = rankOptions(rows);
  const sent = ranked.map(({ trial, current, ...row }) => row); // 試算布局只給方案表
  const data = { draft_revision: draft.revision, priceNote: '示範單價（萬元），只供模擬估價', recommendation, options: sent };
  const lines = order.map(i => ranked[i]).map(r => `${r.recommended ? '★' : ''}${r.rank ?? '－'}. ${r.label}：${r.completedMinutes != null
    ? `完工 ${r.completedMinutes} 分鐘${r.lateMinutes ? `、晚交 ${r.lateMinutes}` : '、準時'}、改動 ${r.changes} 處${r.purchase.length ? `、增購估價 ${r.purchaseTotal} 萬元` : ''}${r.newDocks?.length ? `、新停靠位 ${r.newDocks.join('、')}` : ''}`
    : `不可行（${r.problems.join('、')}）`}`);
  const text = `比較 ${rows.length} 個方案（草稿沒有改動，★ 是推薦；使用者在畫面的方案表選用）：\n${lines.join('\n')}\n${recommendation.text}`;
  return { ok: true, data, text: withJson(text, data), comparison: { planId: planId(draft), input: inputOf(draft, base), order, recommendation, rows: ranked } };
}

// ── 工具表 ──

const describeRail = r => `軌道 ${r.pieces.map(p => p.id).join('、')}${r.docks.length ? `，新停靠位 ${r.docks.join('、')}` : ''}`
  + `${r.trunk ? `，下一段接 ${r.trunk.rail} 第 ${r.trunk.port} 個接面` : ''}`;
const machineTypes = [...Object.keys(catalog).filter(k => catalog[k].group === 'machine'), 'toolrack'];
// 停在停靠位上的模組：type 固定（手臂、交接台）或由每一項的 type 決定（機台與換爪架）
const units = (type, extra = () => ({})) => (layout, resources, item) => {
  const kind = type ?? item?.type;
  if (!type && !machineTypes.includes(kind)) fail(`type 要是 ${machineTypes.join('、')} 之一`);
  checkStock(layout, resources, kind);
  const row = nextModule(layout, kind), docks = kind === 'handoff' ? list(item?.docks, 'docks', 2) : [item?.dock];
  const next = atDock(layout, resources, row, docks[0]);
  return { layout: next, result: { id: row.id, type: kind, dock: docks[0], ...extra(next, row, docks) } };
};
const handoffFaces = (layout, row, docks) => {
  const faces = factoryConfig(layout).fixtures[row.id].docks;
  if (docks[1] !== undefined && !faces.includes(docks[1]))
    fail(`${row.id} 正面接 ${docks[0]} 後，背面${faces[1] ? `是停靠位 ${faces[1]}` : '還沒有停靠位'}，不是 ${docks[1]}`);
  return { docks: faces };
};

const TOOLS = {
  list_recipes: { run: readRecipes },
  get_layout: { run: readLayout },
  get_resources: { run: readResources },
  run_simulation: { run: runSimulation },
  compare_options: { run: compareOptions },
  clear_layout: { write: true, run: draft => clearWhere(draft, r => backbone.has(r.id)) },
  clear_machines: { write: true, run: draft => clearWhere(draft, r => groupOf(r) !== 'machine') },
  place_tracks: { write: true, run: (draft, { pieces, template }) => {
    if (template !== undefined) {
      if (template?.kind !== 'zone_hub') fail('template.kind 只有 zone_hub');
      return writeEach(draft, [template], placeZoneHub, describeRail);
    }
    return writeEach(draft, list(pieces, 'pieces'), placePiece, describeRail);
  } },
  place_arms: { write: true, run: (draft, { arms }) => writeEach(draft, list(arms, 'arms', 10), units('robot'),
    (r, layout) => `手臂 ${r.id} 停在 ${r.dock}，軌道組 ${networkOf(layout, draft, r.id) ?? '未連通'}`) },
  place_handoffs: { write: true, run: (draft, { handoffs }) => writeEach(draft, list(handoffs, 'handoffs', 10), units('handoff', handoffFaces),
    (r, layout) => { const nets = factoryConfig(layout, order(draft)).handoffs.find(h => h.id === r.id)?.faces;
      return `交接台 ${r.id} 正面 ${r.docks[0]}${r.docks[1] ? `、背面 ${r.docks[1]}` : '，背面還沒接軌（用 place_tracks 的 { stop: "' + r.id + '" } 接停靠支軌）'}`
        + (nets ? `，連接 ${nets.map(f => f.network).join(' 與 ')}` : ''); }) },
  place_machines: { write: true, run: (draft, { machines }) => writeEach(draft, list(machines, 'machines', 20), units(null),
    r => `${label(r.type)} ${r.id} 接停靠位 ${r.dock}`) },
  move_module: { write: true, run: (draft, args) => writeEach(draft, [args], (layout, resources, { id, dock, attach, turn }) => {
    const row = layout.modules.find(r => r.id === id) ?? fail(`沒有模組 ${id}`);
    if (fixedRailIds.includes(id)) fail(`${id} 是固定設備，不能移動`);
    const next = groupOf(row) === 'rail'
      ? railAt(layout, resources, row, jointOf({ ...layout, modules: layout.modules.filter(r => r.id !== id) }, attach), turn ?? null)
      : atDock(layout, resources, row, dock);
    const after = next.modules.find(r => r.id === id).pose;
    return { layout: next, result: { id, from: row.pose, to: after } };
  }, r => `${r.id} 從 (${r.from.x}, ${r.from.z}) 移到 (${r.to.x}, ${r.to.z})`) },
  remove_module: { write: true, run: (draft, { ids }) => writeEach(draft, list(ids, 'ids', 60), (layout, resources, id) => {
    const row = layout.modules.find(r => r.id === id) ?? fail(`沒有模組 ${id}`);
    if (fixedRailIds.includes(id)) fail(`${id} 是固定設備，不能移除`);
    return { layout: removeIds(layout, [id]), result: { id, type: row.type } };
  }, r => `移除 ${label(r.type)} ${r.id}，歸還庫存 1 ${unitLabel(r.type)}`) },
};
const WRITE_TOOLS = new Set(Object.keys(TOOLS).filter(name => TOOLS[name].write));
export const TOOL_NAMES = Object.freeze(Object.keys(TOOLS));

// 參數錯誤（未知型號、停靠位不存在…）回 ok:false 的結果，不寫草稿。程式錯誤照樣丟出去。
export function runTool(name, draft, args = {}) {
  if (!Object.hasOwn(TOOLS, name)) return { ok: false, text: `Agent Factory 沒有 ${name} 這個工具。`, data: {} };
  if (!args || typeof args !== 'object' || Array.isArray(args)) return { ok: false, text: `${name} 的參數要是物件。`, data: {} };
  if (!Object.hasOwn(ORDERS, draft.orderId)) return { ok: false, text: `沒有訂單 ${draft.orderId}，${name} 沒有執行。`, data: { written: false } };
  try {
    return TOOLS[name].run(draft, args);
  } catch (error) {
    if (!(error instanceof ToolInputError)) throw error;
    return { ok: false, text: `${name}：${error.message}，沒有寫入草稿。`, data: { written: false } };
  }
}
