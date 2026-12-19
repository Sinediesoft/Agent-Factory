// 場地與庫存面板（P2-2）：改草稿的場地寬深、各型庫存與示範單價。每次改動交給 onChange，草稿版號加一。
// 超量與出界在這裡列出；它們擋套用，不擋編輯。
import { catalog, floorRange, placedCounts, resourceIssues, unitLabel } from './factory-layout.js';

const $ = id => document.getElementById(id);
const groups = [['machine', '機台'], ['robot', '手臂'], ['rail', '軌道']];

function numberInput(label, value, { min, max, step }) {
  const input = document.createElement('input');
  Object.assign(input, { type: 'number', min, step, value: String(value) });
  if (max !== undefined) input.max = max;
  input.setAttribute('aria-label', label);
  return input;
}
const readNumber = (input, ok) => {
  const n = Number(input.value);
  return input.value.trim() !== '' && ok(n) ? n : null;
};

export function mountResourcePanel({ getDraft, onChange }) {
  const body = $('resource-rows'), width = $('floor-width'), depth = $('floor-depth');
  width.min = depth.min = floorRange.min; width.max = depth.max = floorRange.max;
  const rows = new Map();
  for (const [group, title] of groups) {
    const head = document.createElement('tr');
    head.className = 'resource-group';
    head.innerHTML = `<th colspan="5" scope="rowgroup">${title}</th>`;
    body.append(head);
    for (const [type, spec] of Object.entries(catalog)) {
      if (spec.group !== group) continue;
      const tr = document.createElement('tr'), name = document.createElement('th');
      name.scope = 'row'; name.textContent = spec.label;
      const stock = numberInput(spec.label + ' 庫存', 0, { min: 0, step: 1 });
      const price = numberInput(spec.label + ' 示範單價（萬元）', 0, { min: 0, step: 1 });
      const placed = document.createElement('td'), free = document.createElement('td');
      const cell = child => { const td = document.createElement('td'); td.append(child); return td; };
      tr.append(name, cell(stock), placed, free, cell(price));
      body.append(tr);
      rows.set(type, { tr, stock, price, placed, free });
      stock.addEventListener('change', () => edit('stock', type, readNumber(stock, n => Number.isInteger(n) && n >= 0)));
      price.addEventListener('change', () => edit('prices', type, readNumber(price, n => Number.isFinite(n) && n >= 0)));
    }
  }
  const size = n => Number.isFinite(n) && n >= floorRange.min && n <= floorRange.max;
  width.addEventListener('change', () => edit('floor', 'width', readNumber(width, size)));
  depth.addEventListener('change', () => edit('floor', 'depth', readNumber(depth, size)));

  // 不合法的輸入（負數、小數庫存、超出場地範圍）不寫進草稿，欄位回到草稿的值
  function edit(part, key, value) {
    const { resources } = getDraft();
    if (value === null || resources[part][key] === value) return sync();
    onChange({ ...resources, [part]: { ...resources[part], [key]: value } });
  }

  function sync() {
    const { layout, resources } = getDraft(), counts = placedCounts(layout);
    const setValue = (input, n) => { if (Number(input.value) !== n || input.value === '') input.value = String(n); };
    setValue(width, resources.floor.width); setValue(depth, resources.floor.depth);
    let total = 0;
    for (const [type, row] of rows) {
      const stock = resources.stock[type], left = stock - counts[type], unit = unitLabel(type);
      setValue(row.stock, stock); setValue(row.price, resources.prices[type]);
      row.placed.textContent = counts[type] + ' ' + unit;
      row.free.textContent = left + ' ' + unit;
      row.tr.dataset.over = String(left < 0);
      total += stock * resources.prices[type];
    }
    $('resource-total').textContent = total.toLocaleString('zh-TW') + ' 萬元';
    const issues = resourceIssues(layout, resources);
    $('resource-issues').hidden = !issues.length;
    $('resource-issues').textContent = issues.length ? '無法套用：' + issues.join('、') : '';
  }
  sync();
  return { sync };
}
