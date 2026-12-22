// 方案排序與選用（P2-7，主企劃 6.5）。compare_options 的試算在這裡排名、挑推薦；方案表選用也走這裡。
//
// type Purchase = { type, label, quantity, price, subtotal }        subtotal = quantity × price（示範單價，萬元）
// type Row = { index, label, plan_id, ok, problems: string[], completedMinutes: number|null, lateMinutes: number|null,
//              completedTick: number|null（排序用整數 tick，分鐘只給人看）, changes: number, purchase: Purchase[], purchaseTotal: number, ... }
//   changes：以規劃起點（正式布局）為基準，新增、退回、移動、改接的模組數，同一模組只算一次（layout-diff.js）
// rankOptions(rows) 回 { rows：每列加上 rank（並列同名次，不可行為 null）與 recommended, recommendation }
//
// 規則：
//   排名：可行在前 → 準時在前 → 準時的先庫存內、再改動少；晚交的完工早在前。價格不參與排序。
//   推薦：有準時的現有方案（不增購）時，推薦其中改動最少的（同分並列）。
//         沒有時並列「最快的現有方案」與「最好的增購方案」（準時且改動少，都晚交就取最快）。
//         現有方案都不可行時列缺口，不給完工時間。
export const planId = draft => `${draft.id}@${draft.revision}`;

const feasible = r => r.completedMinutes != null;
const onTime = r => feasible(r) && !r.lateMinutes;
const bought = r => r.purchase.length > 0;
const key = r => !feasible(r) ? [2] : onTime(r) ? [0, bought(r) ? 1 : 0, r.changes] : [1, r.completedTick];
const compare = (a, b) => {
  const x = key(a), y = key(b);
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
};
// 一組方案裡排第一的，連同和它同分的
function best(rows) {
  const top = rows.filter(feasible).sort((a, b) => compare(a, b) || a.index - b.index);
  return top.filter(r => !compare(r, top[0]));
}

const late = r => r.lateMinutes ? `晚交 ${r.lateMinutes} 分鐘` : '準時';
const describe = r => `${r.label}（完工 ${r.completedMinutes} 分鐘、${late(r)}、改動 ${r.changes} 處`
  + `${bought(r) ? `、增購估價 ${r.purchaseTotal} 萬元${r.lateMinutes ? '，增購後仍晚交' : ''}` : ''}）`;

function recommend(rows) {
  const existing = rows.filter(r => !bought(r)), buying = rows.filter(bought);
  if (existing.some(onTime)) {
    const picks = best(existing);
    return { rule: 'on_time', picks, text: `推薦改動最少的準時方案：${picks.map(describe).join('；')}${picks.length > 1 ? '（並列）' : ''}。` };
  }
  const fastest = best(existing), extra = best(buying), picks = [...fastest, ...extra];
  const gaps = [...new Set(existing.filter(r => !feasible(r)).flatMap(r => r.problems))];
  const head = fastest.length ? `現有庫存的方案都會晚交。` : `沒有可行的現有方案，缺口：${gaps.join('、') || '沒有試算現有方案'}。`;
  const lines = [fastest.length && `最快的現有方案：${fastest.map(describe).join('；')}`,
    extra.length ? `增購方案：${extra.map(describe).join('；')}` : '沒有可行的增購試算，可以再比較增購方案'].filter(Boolean);
  return { rule: fastest.length ? 'existing_late' : 'no_feasible_existing', picks,
    text: `${head}${picks.length > 1 ? '並列' : ''}${lines.join('；')}。${extra.length ? '增購只是模擬估價，使用者確認後才改庫存。' : ''}` };
}

export function rankOptions(rows) {
  const sorted = [...rows].sort((a, b) => compare(a, b) || a.index - b.index);
  const { rule, picks, text } = recommend(rows);
  const ranked = new Map();
  sorted.forEach((row, i) => {
    const rank = !feasible(row) ? null : i && !compare(row, sorted[i - 1]) ? ranked.get(sorted[i - 1].index).rank : i + 1;
    ranked.set(row.index, { ...row, rank, recommended: picks.includes(row) });
  });
  return { rows: rows.map(r => ranked.get(r.index)), order: sorted.map(r => r.index),
    recommendation: { rule, labels: picks.map(r => r.label), text } };
}

// 方案表選用一列（不經 Hermes）。comparison 是 compare_options 的 Outcome.comparison：
//   { planId, order, recommendation, rows: [Row & { trial: { layout, resources? } | null, current: boolean }] }
// 回 { change, purchase } 或 { error }。有增購時畫面要先請使用者確認「模擬庫存變更」，確認後才把 change 寫進草稿。
export function pickOption(draft, comparison, index) {
  if (comparison.planId !== planId(draft)) return { error: '草稿在比較之後改過了，這份比較已經失效，請重新比較' };
  const row = comparison.rows.find(r => r.index === index);
  if (!row?.trial) return { error: `${row?.label ?? '這個方案'}不可行，不能選用` };
  if (row.current) return { error: '草稿已經是這個方案' };
  return { change: row.trial, purchase: row.purchase };
}

// 確認框的文字：庫存前後與小計，總額是各小計之和
export function purchaseLines(resources, purchase) {
  return purchase.map(p => `${p.label} 庫存 ${resources.stock[p.type]} → ${resources.stock[p.type] + p.quantity}`
    + `（${p.quantity} × ${p.price} ＝ ${p.subtotal} 萬元）`);
}
