// 工單檢查（P7-1，D1）。純函式：讀一份合成工單檔，對到示範單後才能進草稿。不連 MES。
//
// 檔案（JSON）：{ schema, source, external_id, version, demo_order, recipe: { id, version }, quantity, due_minutes }
//   source＋external_id＋version 認一份工單；demo_order 是對應的示範單。due_minutes 是從開工起算的相對交期
// type WorkOrder = { source, externalId, version, orderId, recipe: { id, version }, quantity, dueMinutes }
// 只收和示範單一致的內容：配方、件數或交期不同就列出差異，不能改用別張單代跑。
import { ORDERS } from './config.js';

export const SCHEMA = 'agent-factory.work-order.v1';
const FIELDS = ['schema', 'source', 'external_id', 'version', 'demo_order', 'recipe', 'quantity', 'due_minutes'];
const CODE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// text：檔案內容。回 { ok: true, workOrder } 或 { ok: false, problems }
export function readWorkOrder(text) {
  let data;
  try { data = JSON.parse(text); } catch { return { ok: false, problems: ['檔案不是 JSON'] }; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, problems: ['工單要是一個 JSON 物件'] };
  if (data.schema !== SCHEMA) return { ok: false, problems: [`schema 要是 ${SCHEMA}`] };
  const extra = Object.keys(data).filter(k => !FIELDS.includes(k));
  const workOrder = { source: data.source, externalId: data.external_id, version: data.version, orderId: data.demo_order,
    recipe: { id: data.recipe?.id, version: data.recipe?.version }, quantity: data.quantity, dueMinutes: data.due_minutes };
  const problems = [...extra.map(k => `不認得的欄位 ${k}`), ...workOrderProblems(workOrder)];
  return problems.length ? { ok: false, problems } : { ok: true, workOrder };
}

export function workOrderProblems(w) {
  const problems = [];
  if (!CODE.test(w?.source ?? '')) problems.push('缺少來源（source）或格式不符');
  if (!CODE.test(w?.externalId ?? '')) problems.push('缺少外部單號（external_id）或格式不符');
  if (!Number.isInteger(w?.version) || w.version < 1) problems.push('版號（version）要是正整數');
  if (!Object.hasOwn(ORDERS, w?.orderId ?? '')) return [...problems, `沒有對應的示範單 ${w?.orderId ?? '（未填）'}`];
  const order = ORDERS[w.orderId];
  const same = (label, given, wanted) => { if (given !== wanted) problems.push(`${label}是 ${given ?? '（未填）'}，${order.id} 是 ${wanted}`); };
  same('配方', w.recipe?.id, order.recipe.id);
  same('配方版本', w.recipe?.version, order.recipe.version);
  same('件數', w.quantity, order.quantity);
  same('交期（分鐘）', w.dueMinutes, order.dueMinutes);
  return problems;
}

const sameOrder = (a, b) => a.source === b.source && a.externalId === b.externalId;
const content = w => JSON.stringify([w.orderId, w.recipe.id, w.recipe.version, w.quantity, w.dueMinutes]);
export const sameWorkOrder = (a, b) => Boolean(a && b) && sameOrder(a, b) && a.version === b.version && content(a) === content(b);

// 登記一份工單。list：已登記的 WorkOrder[]，不會改它。回 { status, list }：
//   new 新的；repeated 同來源、單號、版號、內容，不重複登記；
//   conflict 同版不同內容；outdated 已經有更新的版號
export function registerWorkOrder(list, w) {
  const known = list.filter(x => sameOrder(x, w)), same = known.find(x => x.version === w.version);
  if (same) return { status: content(same) === content(w) ? 'repeated' : 'conflict', list };
  if (known.some(x => x.version > w.version)) return { status: 'outdated', list };
  return { status: 'new', list: [...list, w] };
}
