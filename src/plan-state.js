// 草稿與正式布局（P2-1）。編輯器與 Hermes 只改草稿；按「套用」通過檢查與模擬才寫進正式布局。
// 回放與看板跟著正式布局走，草稿只在編輯與預覽時顯示。
//
// type Draft = { id, revision, orderId, layout, resources };         每次改動 revision 加一；捨棄換新 id
// type Applied = { orderId, recipeVersion, layout, resources, appliedAt };  最近一次套用成功的布局
// resources 是場地、庫存與示範單價（factory-layout.js 的 Resources），和布局一樣跟著草稿走、套用才生效。
// type PlanState = { draft: Draft, applied: Applied };
import { ORDERS } from './config.js';
import { defaultResources, factoryConfig, parseFactoryLayout, parseResources, resourceIssues, restoreFactoryLayout } from './factory-layout.js';
import { buildSimulation, validateSimulation } from './sim.js';
import { makeTrackLayout, validateTrackLayout } from './track-layout.js';

export const planKey = 'agentFactory.plan.v1';

// 一份布局在一組資源下跑一張訂單。problems 非空時 run 是空的時刻表（看得到停著的工廠，不能回放）。
// options 照傳給 buildSimulation（正式批次改排後的 isolate，P3-6）
export function runLayout(layout, orderId, resources, options = {}) {
  const config = factoryConfig(layout, ORDERS[orderId]);
  const idle = problems => ({ config, problems,
    run: { config, options: {}, pieces: [], spans: [], events: [], tasks: [], durationTicks: 0, stats: null } });
  const issues = [...resourceIssues(layout, resources), ...config.layoutIssues];
  if (issues.length) return idle(issues);
  const track = config.railNetwork ? [] : validateTrackLayout(makeTrackLayout(config), config);
  if (track.length) return idle(track);
  const run = buildSimulation(config, options), errors = validateSimulation(run);
  return errors.length ? idle(errors) : { config, problems: [], run };
}

const appliedFrom = ({ orderId, layout, resources }, now) =>
  ({ orderId, recipeVersion: ORDERS[orderId].recipe.version, layout, resources, appliedAt: now.toISOString() });
const freshDraft = (applied, newId) =>
  ({ id: newId(), revision: 0, orderId: applied.orderId, layout: applied.layout, resources: applied.resources });
// P2-1 的存檔沒有 resources，讀成預設資源
const readResources = data => data === undefined ? defaultResources() : parseResources(data);

// raw：planKey 的存檔。沒有或壞掉時，舊的 module-layout.v2 當成 SO-001 的正式布局（之後不再寫舊檔）。
export function restorePlan(raw, { legacyLayout = null, oldWire = null, newId = () => crypto.randomUUID(), now = new Date() } = {}) {
  if (raw) try {
    const data = JSON.parse(raw), { draft, applied } = data;
    if (!Object.hasOwn(ORDERS, applied.orderId) || !Object.hasOwn(ORDERS, draft.orderId)) throw Error();
    if (typeof draft.id !== 'string' || !Number.isInteger(draft.revision) || draft.revision < 0) throw Error();
    return {
      draft: { id: draft.id, revision: draft.revision, orderId: draft.orderId,
        layout: parseFactoryLayout(draft.layout), resources: readResources(draft.resources) },
      applied: { orderId: applied.orderId, recipeVersion: String(applied.recipeVersion),
        layout: parseFactoryLayout(applied.layout), resources: readResources(applied.resources), appliedAt: String(applied.appliedAt) },
    };
  } catch { console.warn('草稿存檔格式不符，改用目前的正式布局'); }
  const applied = appliedFrom({ orderId: 'SO-001', layout: restoreFactoryLayout(legacyLayout, oldWire), resources: defaultResources() }, now);
  return { draft: freshDraft(applied, newId), applied };
}

// 換單（P2-8）：新的草稿 ID，布局從正式布局（規劃起點）出發，訂單換成 orderId。
// resources 預設沿用正式布局的資源；三單連續展示開頭傳入固定的預設資源。正式布局要等套用才換訂單。
export const switchOrder = (plan, orderId, { resources = plan.applied.resources, newId = () => crypto.randomUUID() } = {}) =>
  ({ ...plan, draft: { id: newId(), revision: 0, orderId, layout: plan.applied.layout, resources } });

// change：{ layout }、{ resources } 或兩者
export const editDraft = (plan, change) =>
  ({ ...plan, draft: { ...plan.draft, ...change, revision: plan.draft.revision + 1 } });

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
  return [...[...ids].sort(), ...resources, ...order];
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
  return { plan: { ...plan, applied: appliedFrom(plan.draft, now) }, result };
}

// 捨棄：草稿回到正式布局，換新 ID。進行中的 Hermes 規劃看到 ID 變了會重新規劃。
export const discardDraft = (plan, newId = () => crypto.randomUUID()) => ({ ...plan, draft: freshDraft(plan.applied, newId) });
