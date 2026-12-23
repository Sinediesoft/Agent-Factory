// @ts-check
// 核准的方案（P7-1，D2）。瀏覽器把使用者確認的內容連同布局與資源送出，伺服器用同一份程式重算，全部相符才建批。
// 核准內容的形狀見 contracts/production.js 的 Approval
import { DEMO, ORDERS, ROUTING } from './config.js';
import { catalog, parseFactoryLayout, parseResources } from './factory-layout.js';
import { runLayout } from './plan-state.js';
import { newRun, operationsOf } from './production-run.js';
import { workOrderProblems } from './work-order.js';

const total = purchases => purchases.reduce((sum, p) => sum + p.subtotal, 0);

// 建批次要送的內容。applied：plan-state.js 的 Applied；sim：它的時刻表
/**
 * @param {any} applied @param {any} sim
 * @param {{ approvalId: string, scenario: import('./contracts/production.js').Scenario,
 *   settings?: import('./contracts/production.js').RunSettings }} options
 * @returns {import('./contracts/production.js').BatchInput}
 */
export function batchInput(applied, sim, { approvalId, scenario, settings }) {
  const { id, date, ...run } = newRun({ id: '', date: '', orderId: applied.orderId, sim, scenario, settings });
  const { draftId, draftRevision, stockBefore, stockEdits, purchases } = applied.basis;
  return { ...run, recipeVersion: applied.recipeVersion, layout: applied.layout, resources: applied.resources,
    approval: { id: approvalId, draftId, draftRevision, simulator: DEMO.version, completedTick: sim.stats.completedTick,
      workOrder: applied.workOrder ?? null, stockBefore, stockEdits, purchases, purchaseTotal: total(purchases) } };
}

const reject = (code, message) => ({ ok: false, code, message: `${message}，請重新比較方案` });
const malformed = message => ({ ok: false, code: 'bad_request', message });
const count = n => Number.isInteger(n) && n >= 0;
const records = value => value && typeof value === 'object' && !Array.isArray(value);

// 伺服器重算。回 { ok: true, layout, resources }（檢查過的內容）或 { ok: false, code, message }。不寫任何東西
export function verifyPlan(input) {
  const { approval } = input ?? {}, plan = input?.revisions?.[0];
  if (!records(approval) || typeof approval.id !== 'string' || !approval.id || typeof approval.draftId !== 'string'
    || !count(approval.draftRevision) || !records(approval.stockBefore) || !records(approval.stockEdits)
    || !Array.isArray(approval.purchases)) return malformed('缺少方案核准內容（approval）或格式不符');
  if (input.revisions.length !== 1 || !Array.isArray(plan?.operations)) return malformed('要有第 1 版工序');
  if (!Object.hasOwn(ORDERS, input.orderId ?? '')) return reject('unknown_order', `沒有訂單 ${input.orderId}`);
  const { recipe } = ORDERS[input.orderId];
  if (input.recipeVersion !== recipe.version || input.recipeCode !== recipe.code)
    return reject('recipe_changed', `配方版本是 ${input.recipeVersion}，目前是 ${recipe.version}`);
  if (input.routingVersion !== ROUTING.network || approval.simulator !== DEMO.version)
    return reject('simulator_changed', '方案是用另一版路由或排程器算的');
  let layout, resources;
  try { layout = parseFactoryLayout(input.layout); resources = parseResources(input.resources); }
  catch { return malformed('布局或資源格式不符'); }

  if (approval.workOrder) {
    const problems = workOrderProblems(approval.workOrder);
    if (approval.workOrder.orderId !== input.orderId) problems.push(`工單對應 ${approval.workOrder.orderId}，方案是 ${input.orderId}`);
    if (problems.length) return reject('work_order_mismatch', `工單和方案不符：${problems.join('、')}`);
  }
  const bought = {};
  for (const p of approval.purchases) {
    if (!Object.hasOwn(catalog, p?.type ?? '') || !Number.isInteger(p.quantity) || p.quantity < 1) return malformed('增購明細格式不符');
    if (p.price !== resources.prices[p.type] || p.subtotal !== p.quantity * p.price)
      return reject('estimate_changed', `${catalog[p.type].label} 確認時單價 ${p.price} 萬元，目前是 ${resources.prices[p.type]} 萬元`);
    bought[p.type] = (bought[p.type] ?? 0) + p.quantity;
  }
  if (approval.purchaseTotal !== total(approval.purchases)) return reject('estimate_changed', '增購總額和明細不符');
  for (const type of Object.keys(catalog)) {
    const wanted = approval.stockBefore[type] + (bought[type] ?? 0) + (approval.stockEdits[type] ?? 0);
    if (wanted !== resources.stock[type])
      return reject('unconfirmed_stock', `${catalog[type].label} 庫存 ${resources.stock[type]}，已確認的是 ${wanted}`);
  }

  const { problems, run } = runLayout(layout, input.orderId, resources);
  if (problems.length) return reject('infeasible', `伺服器重算不可行：${problems.join('、')}`);
  if (run.stats.completedTick !== approval.completedTick || run.durationTicks !== plan.durationTicks
    || JSON.stringify(operationsOf(run)) !== JSON.stringify(plan.operations))
    return reject('schedule_changed', '伺服器重算的時刻表和確認的方案不同');
  return { ok: true, layout, resources };
}
