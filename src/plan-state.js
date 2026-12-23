// 草稿與正式布局（P2-1）。編輯器與 Hermes 只改草稿；按「套用」通過檢查與模擬才寫進正式布局。
// 回放與看板跟著正式布局走，草稿只在編輯與預覽時顯示。
//
// type Draft = { id, revision, orderId, layout, resources, workOrder, purchases, stockEdits };  每次改動 revision 加一；捨棄換新 id
//   workOrder：匯入的工單（work-order.js）或 null。purchases、stockEdits：上次套用以來，使用者確認的增購與手動調整的庫存
// type Applied = { orderId, recipeVersion, layout, resources, workOrder, basis, appliedAt };  最近一次套用成功的布局
//   basis = { draftId, draftRevision, stockBefore, purchases, stockEdits }：套用自哪一版草稿、庫存變動的出處（plan-approval.js 核對）
// resources 是場地、庫存與示範單價（factory-layout.js 的 Resources），和布局一樣跟著草稿走、套用才生效。
// type PlanState = { draft: Draft, applied: Applied };
import { ORDERS, ROUTING } from './config.js';
import { defaultResources, factoryConfig, parseFactoryLayout, parseResources, resourceIssues, restoreFactoryLayout } from './factory-layout.js';
import { buildSimulation, validateSimulation } from './sim.js';
import { sameWorkOrder } from './work-order.js';
import { makeTrackLayout, validateTrackLayout } from './track-layout.js';

export const planKey = 'agentFactory.plan.v1';

// 一份布局在一組資源下跑一張訂單。problems 非空時 run 是空的時刻表（看得到停著的工廠，不能回放）。
// routing 是路由版本，預設用通用路網；其他 options 照傳給 buildSimulation（正式批次改排後的 isolate，P3-6）
// 沒有這張訂單就丟例外，不能默默改跑別張
/**
 * @param {any} layout @param {string} orderId @param {any} resources
 * @param {{ routing?: string, isolate?: { piece: string, tick: number }[] }} [options]
 */
export function runLayout(layout, orderId, resources, { routing = ROUTING.network, ...options } = {}) {
  if (!Object.hasOwn(ORDERS, orderId)) throw new Error(`沒有訂單 ${orderId}`);
  const config = factoryConfig(layout, ORDERS[orderId], { routing });
  const idle = problems => ({ config, problems,
    run: { config, options: {}, pieces: [], spans: [], events: [], tasks: [], durationTicks: 0, stats: null } });
  const issues = [...resourceIssues(layout, resources), ...config.layoutIssues];
  if (issues.length) return idle(issues);
  const track = config.railNetwork ? [] : validateTrackLayout(makeTrackLayout(config), config);
  if (track.length) return idle(track);
  const run = buildSimulation(config, options), errors = validateSimulation(run);
  return errors.length ? idle(errors) : { config, problems: [], run };
}

const appliedFrom = ({ id, revision, orderId, layout, resources, workOrder, purchases, stockEdits }, stockBefore, now) =>
  ({ orderId, recipeVersion: ORDERS[orderId].recipe.version, layout, resources, workOrder,
    basis: { draftId: id, draftRevision: revision, stockBefore, purchases, stockEdits }, appliedAt: now.toISOString() });
const NO_CHANGES = { purchases: [], stockEdits: {} };
const freshDraft = (applied, newId) => ({ id: newId(), revision: 0, orderId: applied.orderId, layout: applied.layout,
  resources: applied.resources, workOrder: applied.workOrder, ...NO_CHANGES });
// P2-1 的存檔沒有 resources，讀成預設資源
const readResources = data => data === undefined ? defaultResources() : parseResources(data);

// P7-1 以前的草稿沒記庫存變動的出處，差額都當成手動調整
const readStockChanges = (draft, applied) => draft.purchases ? { purchases: draft.purchases, stockEdits: draft.stockEdits }
  : { purchases: [], stockEdits: stockDelta(readResources(applied.resources).stock, readResources(draft.resources).stock) };
const stockDelta = (from, to) => Object.fromEntries(Object.keys(to).filter(t => to[t] !== from[t]).map(t => [t, to[t] - from[t]]));

// raw：planKey 的存檔。沒有或壞掉時，舊的 module-layout.v2 當成 SO-001 的正式布局（之後不再寫舊檔）。
export function restorePlan(raw, { legacyLayout = null, oldWire = null, newId = () => crypto.randomUUID(), now = new Date() } = {}) {
  if (raw) try {
    const data = JSON.parse(raw), { draft, applied } = data;
    if (!Object.hasOwn(ORDERS, applied.orderId) || !Object.hasOwn(ORDERS, draft.orderId)) throw Error();
    if (typeof draft.id !== 'string' || !Number.isInteger(draft.revision) || draft.revision < 0) throw Error();
    return {
      draft: { id: draft.id, revision: draft.revision, orderId: draft.orderId,
        layout: parseFactoryLayout(draft.layout), resources: readResources(draft.resources),
        workOrder: draft.workOrder ?? null, ...readStockChanges(draft, applied) },
      applied: { orderId: applied.orderId, recipeVersion: String(applied.recipeVersion),
        layout: parseFactoryLayout(applied.layout), resources: readResources(applied.resources), workOrder: applied.workOrder ?? null,
        basis: applied.basis ?? { draftId: `saved-${applied.appliedAt}`, draftRevision: 0,
          stockBefore: readResources(applied.resources).stock, ...NO_CHANGES }, appliedAt: String(applied.appliedAt) },
    };
  } catch { console.warn('草稿存檔格式不符，改用目前的正式布局'); }
  const resources = defaultResources();
  const applied = appliedFrom({ id: 'shipped', revision: 0, orderId: 'SO-001', layout: restoreFactoryLayout(legacyLayout, oldWire),
    resources, workOrder: null, ...NO_CHANGES }, resources.stock, now);
  return { draft: freshDraft(applied, newId), applied };
}

// 換單（P2-8）：新的草稿 ID，布局從正式布局（規劃起點）出發，訂單換成 orderId。
// resources 預設沿用正式布局的資源；三單連續展示開頭傳入固定的預設資源。正式布局要等套用才換訂單。
export const switchOrder = (plan, orderId, { resources = plan.applied.resources, workOrder = null, newId = () => crypto.randomUUID() } = {}) =>
  ({ ...plan, draft: { id: newId(), revision: 0, orderId, layout: plan.applied.layout, resources, workOrder,
    purchases: [], stockEdits: stockDelta(plan.applied.resources.stock, resources.stock) } });

// change：{ layout }、{ resources } 或兩者。改到庫存時要說出處：purchase 是使用者確認過的增購明細，
// manual 是資源面板的手動調整。都沒說的庫存變動不記出處，伺服器核對時會擋下
export function editDraft(plan, change, { purchase = [], manual = false } = {}) {
  const { draft } = plan, stockEdits = { ...draft.stockEdits };
  if (manual) for (const [type, n] of Object.entries(stockDelta(draft.resources.stock, change.resources.stock)))
    stockEdits[type] = (stockEdits[type] ?? 0) + n;
  return { ...plan, draft: { ...draft, ...change, purchases: [...draft.purchases, ...purchase], stockEdits, revision: draft.revision + 1 } };
}

const resourceParts = { floor: '場地', stock: '庫存', prices: '單價' };
// 草稿和正式布局不同的模組 ID：新增、移除、移動，以及優先機台換人的兩台；資源有改的部分與換了訂單接在後面
export function draftChanges(plan) {
  const before = new Map(plan.applied.layout.modules.map(r => [r.id, JSON.stringify(r)]));
  const after = new Map(plan.draft.layout.modules.map(r => [r.id, JSON.stringify(r)]));
  const ids = new Set([...before.keys(), ...after.keys()].filter(id => before.get(id) !== after.get(id)));
  const { preferred: a } = plan.applied.layout, { preferred: b } = plan.draft.layout;
  for (const type of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (a[type] !== b[type]) for (const id of [a[type], b[type]]) if (id) ids.add(id);
  }
  const resources = Object.entries(resourceParts)
    .filter(([key]) => JSON.stringify(plan.applied.resources[key]) !== JSON.stringify(plan.draft.resources[key])).map(([, label]) => label);
  const order = plan.draft.orderId !== plan.applied.orderId ? [`訂單 ${plan.applied.orderId} → ${plan.draft.orderId}`] : [];
  const { workOrder } = plan.draft;
  const imported = workOrder && !sameWorkOrder(workOrder, plan.applied.workOrder) ? [`工單 ${workOrder.externalId} 第 ${workOrder.version} 版`] : [];
  return [...[...ids].sort(), ...resources, ...order, ...imported];
}

// 套用：檢查布局、建時刻表、驗證模擬，全過才換正式布局。失敗時 plan 原封不動，problems 是原因。
export function applyDraft(plan, { now = new Date(), run = runLayout } = {}) {
  let result;
  try {
    result = run(plan.draft.layout, plan.draft.orderId, plan.draft.resources);
  } catch (error) {
    return { plan, problems: [error.message] };
  }
  if (result.problems.length) return { plan, problems: result.problems };
  return { plan: { draft: { ...plan.draft, ...NO_CHANGES }, applied: appliedFrom(plan.draft, plan.applied.resources.stock, now) }, result };
}

// 捨棄：草稿回到正式布局，換新 ID。進行中的 Hermes 規劃看到 ID 變了會重新規劃。
export const discardDraft = (plan, newId = () => crypto.randomUUID()) => ({ ...plan, draft: freshDraft(plan.applied, newId) });
