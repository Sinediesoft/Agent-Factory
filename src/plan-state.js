// 草稿與正式布局（P2-1）。編輯器與 Hermes 只改草稿；按「套用」通過檢查與模擬才寫進正式布局。
// 回放與看板跟著正式布局走，草稿只在編輯與預覽時顯示。
//
// type Draft = { id, revision, orderId, layout };                    每次改動 revision 加一；捨棄換新 id
// type Applied = { orderId, recipeVersion, layout, appliedAt };      最近一次套用成功的布局
// type PlanState = { draft: Draft, applied: Applied };
import { ORDERS } from './config.js';
import { factoryConfig, parseFactoryLayout, restoreFactoryLayout } from './factory-layout.js';
import { buildSimulation, validateSimulation } from './sim.js';
import { makeTrackLayout, validateTrackLayout } from './track-layout.js';

export const planKey = 'agentFactory.plan.v1';

// 一份布局跑一張訂單。problems 非空時 run 是空的時刻表（看得到停著的工廠，不能回放）。
export function runLayout(layout, orderId) {
  const config = factoryConfig(layout, ORDERS[orderId]);
  const idle = problems => ({ config, problems,
    run: { config, options: {}, pieces: [], spans: [], events: [], tasks: [], durationTicks: 0, stats: null } });
  if (config.layoutIssues.length) return idle(config.layoutIssues);
  const track = config.railNetwork ? [] : validateTrackLayout(makeTrackLayout(config), config);
  if (track.length) return idle(track);
  const run = buildSimulation(config), errors = validateSimulation(run);
  return errors.length ? idle(errors) : { config, problems: [], run };
}

const appliedFrom = (orderId, layout, now) =>
  ({ orderId, recipeVersion: ORDERS[orderId].recipe.version, layout, appliedAt: now.toISOString() });
const freshDraft = (applied, newId) => ({ id: newId(), revision: 0, orderId: applied.orderId, layout: applied.layout });

// raw：planKey 的存檔。沒有或壞掉時，舊的 module-layout.v2 當成 SO-001 的正式布局（之後不再寫舊檔）。
export function restorePlan(raw, { legacyLayout = null, oldWire = null, newId = () => crypto.randomUUID(), now = new Date() } = {}) {
  if (raw) try {
    const data = JSON.parse(raw), { draft, applied } = data;
    if (!Object.hasOwn(ORDERS, applied.orderId) || draft.orderId !== applied.orderId) throw Error();
    if (typeof draft.id !== 'string' || !Number.isInteger(draft.revision) || draft.revision < 0) throw Error();
    return {
      draft: { id: draft.id, revision: draft.revision, orderId: draft.orderId, layout: parseFactoryLayout(draft.layout) },
      applied: { orderId: applied.orderId, recipeVersion: String(applied.recipeVersion),
        layout: parseFactoryLayout(applied.layout), appliedAt: String(applied.appliedAt) },
    };
  } catch { console.warn('草稿存檔格式不符，改用目前的正式布局'); }
  const applied = appliedFrom('SO-001', restoreFactoryLayout(legacyLayout, oldWire), now);
  return { draft: freshDraft(applied, newId), applied };
}

export const editDraft = (plan, layout) =>
  ({ ...plan, draft: { ...plan.draft, revision: plan.draft.revision + 1, layout } });

// 草稿和正式布局不同的模組 ID：新增、移除、移動，以及優先機台換人的兩台
export function draftChanges(plan) {
  const before = new Map(plan.applied.layout.modules.map(r => [r.id, JSON.stringify(r)]));
  const after = new Map(plan.draft.layout.modules.map(r => [r.id, JSON.stringify(r)]));
  const ids = new Set([...before.keys(), ...after.keys()].filter(id => before.get(id) !== after.get(id)));
  const { preferred: a } = plan.applied.layout, { preferred: b } = plan.draft.layout;
  for (const type of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (a[type] !== b[type]) for (const id of [a[type], b[type]]) if (id) ids.add(id);
  }
  return [...ids].sort();
}

// 套用：檢查布局、建時刻表、驗證模擬，全過才換正式布局。失敗時 plan 原封不動，problems 是原因。
export function applyDraft(plan, { now = new Date(), run = runLayout } = {}) {
  let result;
  try {
    result = run(plan.draft.layout, plan.draft.orderId);
  } catch (error) {
    return { plan, problems: [error.message] };
  }
  if (result.problems.length) return { plan, problems: result.problems };
  return { plan: { ...plan, applied: appliedFrom(plan.draft.orderId, plan.draft.layout, now) }, result };
}

// 捨棄：草稿回到正式布局，換新 ID。進行中的 Hermes 規劃看到 ID 變了會重新規劃。
export const discardDraft = (plan, newId = () => crypto.randomUUID()) => ({ ...plan, draft: freshDraft(plan.applied, newId) });
