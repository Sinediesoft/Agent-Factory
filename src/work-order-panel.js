// 工單匯入（P7-1，D1）：選檔後先唯讀預覽，按「帶入草稿」才換單。規則在 work-order.js，這裡只有畫面與登記簿的存取。
// 登記簿存在這個瀏覽器；伺服器建批時另外核對同版內容（services/production/store.js）。
import { readWorkOrder, registerWorkOrder, sameWorkOrder } from './work-order.js';

const KEY = 'agentFactory.workOrders.v1';
const $ = id => document.getElementById(id);
const row = (label, value) => {
  const dt = document.createElement('dt'), dd = document.createElement('dd');
  dt.textContent = label; dd.textContent = value;
  return [dt, dd];
};

// current()：草稿目前的工單。block()：現在不能換單的原因或 null。onUse(workOrder)：帶入草稿，回 false 是使用者取消
export function mountWorkOrderPanel({ current, block, onUse, storage = localStorage }) {
  const file = $('work-order-file'), facts = $('work-order-facts'), note = $('work-order-note'), use = $('work-order-use');
  let pending = null;

  function load() { try { const list = JSON.parse(storage.getItem(KEY)); return Array.isArray(list) ? list : []; } catch { return []; } }
  function say(text, tone = '') { note.textContent = text; note.dataset.tone = tone; }
  function preview(w) {
    facts.hidden = !w;
    facts.replaceChildren(...w ? [row('來源', w.source), row('外部單號', `${w.externalId} · 第 ${w.version} 版`), row('對應示範單', w.orderId),
      row('配方', `${w.recipe.id} · ${w.recipe.version}`), row('件數', `${w.quantity} 件`), row('交期', `開工後 ${w.dueMinutes} 分鐘`)].flat() : []);
  }
  function check(w) {
    const { status } = registerWorkOrder(load(), w);
    if (status === 'conflict') return say(`已收過 ${w.externalId} 第 ${w.version} 版，但內容不同。請向來源確認，或改用新的版號。`, 'blocked');
    if (status === 'outdated') return say(`已經有 ${w.externalId} 更新的版本，不能改回第 ${w.version} 版。`, 'blocked');
    if (sameWorkOrder(current(), w)) return say('這份工單已經在草稿裡，沒有重建。');
    pending = w;
    say(status === 'repeated' ? '這份工單先前匯入過，不會重複登記。' : '內容和示範單一致。帶入後草稿會從正式布局重新開始。');
  }

  file.addEventListener('change', async () => {
    const [chosen] = file.files;
    file.value = ''; // 同一個檔案改過後能再選一次
    if (!chosen) return;
    pending = null; preview(null);
    const out = readWorkOrder(await chosen.text());
    if (out.ok) { preview(out.workOrder); check(out.workOrder); } else say(`不能匯入 ${chosen.name}：${out.problems.join('、')}。`, 'blocked');
    sync();
  });
  use.addEventListener('click', () => {
    const { status, list } = registerWorkOrder(load(), pending);
    if (status !== 'new' && status !== 'repeated') { pending = null; say('登記簿已經變了，請重新選檔。', 'blocked'); return sync(); }
    if (onUse(pending) === false) return;
    let saved = '';
    try { storage.setItem(KEY, JSON.stringify(list)); } catch { saved = '瀏覽器存檔失敗，重新整理後會忘記這次登記。'; }
    say(`已帶入草稿：${pending.externalId} 第 ${pending.version} 版。${saved}`, saved && 'blocked');
    pending = null;
    sync();
  });
  function sync() {
    const w = current(), reason = block();
    $('work-order-current').textContent = w ? `${w.externalId} · 第 ${w.version} 版` : '未匯入';
    use.hidden = !pending;
    use.disabled = Boolean(reason);
    use.title = reason ?? '';
  }
  sync();
  return { sync };
}
