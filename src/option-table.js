// 方案表（P2-7）：顯示 compare_options 最近一次的試算，使用者在這裡選用方案，不經 Hermes。
// 有增購的方案要先確認「模擬庫存變更」才寫進草稿；寫進去之後照常按「儲存套用」驗證。
// 草稿一改（版號變了），這份比較就失效，只能看不能選。重新整理後從 sessionStorage 讀回來。
import { pickOption, planId, purchaseLines } from './plan-options.js';

const KEY = 'agentFactory.options.v1';
const $ = id => document.getElementById(id);
const el = (tag, text, cls) => Object.assign(document.createElement(tag), text !== undefined ? { textContent: text } : {}, cls ? { className: cls } : {});
const minutes = n => n == null ? '—' : n.toFixed(1);

// getDraft()：目前的草稿。onPick(change, purchase)：把選用的方案寫進草稿（editDraft，播改動動畫）；purchase 是使用者確認過的增購明細。
export function mountOptionTable({ getDraft, onPick, storage = sessionStorage }) {
  const body = $('option-rows'), status = $('option-status'), advice = $('option-advice'), confirmBox = $('option-confirm');
  let comparison = load(), picked = null, pending = null;

  function load() { try { return JSON.parse(storage.getItem(KEY)); } catch { return null; } }
  function show(next) {
    comparison = next; picked = null; pending = null;
    save();
    sync();
  }
  function save() { try { storage.setItem(KEY, JSON.stringify(comparison)); } catch { /* 太大存不下：這次分頁還看得到 */ } }

  // 回錯誤字串；選用成功或等待確認增購時回 null
  function choose(row) {
    const out = pickOption(getDraft(), comparison, row.index);
    if (out.error) { status.textContent = out.error; return out.error; }
    if (out.purchase.length) { pending = { row, ...out }; sync(); return null; }
    commit(row, out.change, []);
    return null;
  }
  function commit(row, change, purchase) {
    picked = row.label; pending = null;
    comparison = { ...comparison, picked: { index: row.index, at: new Date().toISOString() } }; // 選用紀錄跟比較存在一起
    save();
    onPick(change, purchase);
  }
  $('option-confirm-yes').addEventListener('click', () => pending && commit(pending.row, pending.change, pending.purchase));
  $('option-confirm-no').addEventListener('click', () => { pending = null; sync(); });

  function cells(row, fresh) {
    const tr = el('tr');
    tr.dataset.recommended = String(row.recommended);
    tr.append(el('td', row.rank == null ? '－' : (row.recommended ? '★ ' : '') + row.rank), el('th', row.label));
    tr.firstChild.title = row.recommended ? '推薦' : '';
    tr.lastChild.scope = 'row';
    if (row.completedMinutes == null) {
      const gap = el('td', '不可行：' + row.problems.join('、'), 'option-gap');
      gap.colSpan = 5;
      tr.append(gap);
    } else {
      const purchase = el('td');
      if (row.purchase.length) {
        for (const p of row.purchase) purchase.append(el('span', `${p.label} ${p.quantity} × ${p.price} ＝ ${p.subtotal}`));
        purchase.append(el('b', `總額 ${row.purchaseTotal} 萬元`));
      } else purchase.textContent = '無（0 萬元）';
      tr.append(el('td', row.equipment.map(e => `${e.label} ${e.change > 0 ? '+' : ''}${e.change}`).join('、') || '無'),
        el('td', `${row.changes} 處`), el('td', minutes(row.completedMinutes)),
        el('td', row.lateMinutes ? minutes(row.lateMinutes) : '準時', row.lateMinutes ? 'option-late' : ''), purchase);
    }
    const action = el('td'), button = el('button', row.current ? '目前草稿' : '選用');
    button.type = 'button';
    button.disabled = !fresh || row.current || row.completedMinutes == null || Boolean(pending);
    button.addEventListener('click', () => choose(row));
    action.append(button);
    tr.append(action);
    return tr;
  }

  function sync() {
    $('option-panel').dataset.empty = String(!comparison);
    if (!comparison) { body.replaceChildren(); advice.textContent = ''; status.textContent = '從上方試排送入方案，或請 Hermes 比較方案。'; return; }
    const draft = getDraft(), fresh = comparison.planId === planId(draft);
    if (!fresh) pending = null;
    const rows = comparison.order.map(i => comparison.rows.find(r => r.index === i));
    body.replaceChildren(...rows.map(row => cells(row, fresh)));
    advice.textContent = comparison.recommendation.text;
    status.textContent = picked ? `已選用「${picked}」，檢查草稿後按上方的「儲存套用」。`
      : fresh ? `比較的是草稿 r${draft.revision}。★ 是推薦。` : '草稿在比較之後改過了，這份比較已經失效，請重新比較。';
    confirmBox.hidden = !pending;
    if (pending) {
      const { resources } = draft;
      $('option-confirm-title').textContent = `確認模擬庫存變更：${pending.row.label}`;
      $('option-confirm-lines').replaceChildren(...purchaseLines(resources, pending.purchase).map(line => el('li', line)),
        el('li', `總額 ${pending.row.purchaseTotal} 萬元（模擬估價，不會下單）`));
    }
  }
  sync();
  // pick(index)：三單連續展示預選推薦方案，跟使用者按「選用」走同一條路
  return { show, sync, get comparison() { return comparison; },
    pick: index => { const row = comparison?.rows.find(r => r.index === index); return row ? choose(row) : '方案表沒有這一列'; } };
}
