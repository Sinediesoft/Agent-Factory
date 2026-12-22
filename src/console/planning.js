// 本機試排沿用 Hermes 的比較、排名與購置確認流程。預覽不寫草稿、不啟動批次。
import { runTool } from '../agent-tools.js';
import { ORDERS, ROUTING, ticksToSeconds } from '../config.js';
import { catalog, layoutSnapshot, placedCounts } from '../factory-layout.js';
import { planId } from '../plan-options.js';
import { runLayout } from '../plan-state.js';
import { operationsOf } from '../production-run.js';

export function compareDraft(draft, machineKey, dockCode) {
  if (!Object.hasOwn(ORDERS, draft.orderId)) throw Error('找不到草稿訂單');
  const order = ORDERS[draft.orderId];
  const { modules, emptyDocks } = layoutSnapshot(draft.layout, order);
  const docks = emptyDocks.filter(d => d.accepts.includes('machine')).map(d => d.code);
  const dock = docks.includes(dockCode) ? dockCode : docks.includes('B') ? 'B' : docks[0];
  // 只列本單需要的機型。缺少某型時，可以從庫存補上或模擬增購。
  const machines = order.recipe.route.flatMap(step => {
    const type = Object.keys(catalog).find(t => catalog[t].stage === step.id);
    const placed = modules.filter(m => m.type === type);
    return placed.length ? placed.map(m => ({ key: m.id, type, id: m.id, label: `${m.id} · ${step.title}` }))
      : [{ key: `missing-${type}`, type, label: `${step.title} · 未配置` }];
  });
  const machine = machines.find(m => m.key === machineKey) ?? machines.find(m => !m.id)
    ?? machines.find(m => m.type === 'feature') ?? machines[0];
  const { id, type } = machine;
  const options = [{ label: '目前草稿' }];
  if (dock) {
    if (id) options.push({ label: `移 ${id} 至 ${dock} 位`,
      edits: [{ name: 'move_module', arguments: { id, dock } }] });
    const buy = draft.resources.stock[type] <= placedCounts(draft.layout)[type];
    options.push({ label: `${dock} 位${buy ? '增購' : '調入庫存'} ${catalog[type].label}`,
      purchase: buy ? { [type]: 1 } : {},
      edits: [{ name: 'place_machines', arguments: { machines: [{ type, dock }] } }] });
  }
  const result = runTool('compare_options', draft, { options });
  if (!result.ok) throw Error(result.text);
  return { order, machines, machine, docks, dock, comparison: result.comparison };
}

const feasible = row => row.trial && row.completedMinutes != null && !row.problems.length;

export function previewSchedule(draft, row) {
  if (!feasible(row)) return null;
  const { layout, resources = draft.resources } = row.trial;
  const { config, run, problems } = runLayout(layout, draft.orderId, resources);
  if (problems.length) throw Error(problems.join('、'));
  return { config, pieces: run.pieces.map(p => p.id), operations: operationsOf(run) };
}

const node = (tag, className, text = '') => Object.assign(document.createElement(tag), { className, textContent: text });
const pad = n => String(n).padStart(2, '0');
const clock = seconds => [seconds / 3600, seconds / 60 % 60, seconds % 60].map(n => pad(Math.floor(n))).join(':');
const colors = ['#61c9ff', '#ff9954', '#48dcb4', '#bda5ff', '#ffda7b', '#f68aab'];

function optionCard(row, due) {
  const card = node('button', 'plan-card');
  card.type = 'button';
  const line = node('span', 'plan-line', `方案 ${pad(row.index + 1)}`);
  if (row.recommended) line.append(node('b', 'plan-good', '規則推薦'));
  card.append(line, node('b', 'plan-label', row.label));
  if (!feasible(row)) {
    card.disabled = true;
    card.title = row.problems.join('、');
    card.append(node('span', 'plan-late', '無法排程'), node('span', 'plan-gap', card.title));
    return card;
  }
  const timing = node('span', 'plan-line');
  const minutes = node('strong', '', row.completedMinutes.toFixed(1));
  minutes.append(node('small', '', ' 分'));
  const delta = due - row.completedMinutes;
  timing.append(minutes, node('b', delta < 0 ? 'plan-late' : 'plan-good',
    delta ? `${delta < 0 ? '晚交' : '提前'} ${Math.abs(delta).toFixed(1)} 分` : '準時'));
  card.append(timing, node('span', '', `改動 ${row.changes} 處　增購估價 ${row.purchaseTotal} 萬元`));
  return card;
}

function renderChart(chart, row, schedule, horizon) {
  const { config, operations, pieces } = schedule;
  const { dueMinutes } = config.order;
  const span = Math.max(30, Math.ceil(horizon / 300) * 30);
  const end = Math.ceil(horizon / span) * span;
  const position = tick => `${ticksToSeconds(tick, config) / 60 / end * 100}%`;
  const heading = node('div', 'plan-heading');
  heading.append(node('b', '', `加工甘特圖　${row.label}`),
    node('span', '', `${config.routingVersion === ROUTING.network ? '通用路網' : '出廠路由'}　虛線為交期 ${dueMinutes} 分`));
  const pan = node('div', 'plan-pan');
  const grid = node('div', 'plan-grid');
  grid.style.setProperty('--interval', `${100 * span / end}%`);
  grid.style.setProperty('--due', `${100 * dueMinutes / end}%`);
  const axis = node('div', 'plan-axis');
  for (let t = 0; t <= end; t += span) axis.append(node('span', '', t));
  grid.append(node('span', 'plan-station', '機台 / 分'), axis);
  const legend = node('div', 'plan-pieces');
  const tones = new Map(pieces.map((id, i) => [id, colors[i % colors.length]]));
  for (const [id, color] of tones) {
    const key = node('span', '', id);
    key.style.setProperty('--piece', color);
    legend.append(key);
  }
  const detail = node('output', 'plan-detail', `共 ${operations.length} 道加工，點選色條檢視工序與起訖時間。`);
  let selected;
  for (const station of Object.keys(config.stations)) {
    const lane = node('div', 'plan-lane');
    for (const op of operations.filter(o => o.station === station)) {
      const bar = node('button', 'plan-bar');
      const step = config.recipe.route[op.index - 1];
      const start = ticksToSeconds(op.start, config), stop = ticksToSeconds(op.end, config);
      bar.type = 'button';
      bar.title = `${op.piece} · 第 ${op.index} 道 ${step.title} · ${station} · ${clock(start)} – ${clock(stop)}`;
      bar.setAttribute('aria-label', bar.title);
      bar.setAttribute('aria-pressed', 'false');
      bar.style.left = position(op.start);
      bar.style.width = position(op.end - op.start);
      bar.style.setProperty('--piece', tones.get(op.piece));
      bar.addEventListener('click', () => {
        selected?.setAttribute('aria-pressed', 'false');
        selected = bar;
        bar.setAttribute('aria-pressed', 'true');
        detail.textContent = `${bar.title}（${((stop - start) / 60).toFixed(1)} 分）`;
      });
      lane.append(bar);
    }
    grid.append(node('b', 'plan-station', station), lane);
  }
  pan.append(grid);
  chart.replaceChildren(heading, pan, legend, detail);
}

export function mountPlanning(root, { getDraft, onCompare }) {
  root.classList.add('af-planner');
  root.innerHTML = `
    <div class="plan-tools">
      <div><h3>本機候選試算</h3><span class="plan-order"></span></div>
      <label>機台<select class="plan-machine"></select></label>
      <label>目標位<select class="plan-dock"></select></label>
      <button class="plan-send" type="button">送至方案表</button>
    </div>
    <p class="plan-notice" role="status"></p>
    <div class="plan-cards" role="group" aria-label="選擇方案預覽加工排程"></div>
    <div class="plan-chart"></div>
    <p class="plan-note">改動數以正式布局為準。三案同用通用路網，未計拆裝、校正、試切與停機。送至方案表後可選用並確認模擬增購。</p>`;
  const part = name => root.querySelector(`.plan-${name}`);
  const machine = part('machine'), dock = part('dock'), send = part('send');
  const notice = part('notice'), cards = part('cards'), chart = part('chart');
  let previous, comparison;

  function calculate(draft, keepSelection) {
    comparison = null;
    machine.disabled = dock.disabled = send.disabled = true;
    cards.replaceChildren();
    chart.replaceChildren();
    part('order').textContent = '';
    notice.textContent = '';
    const key = keepSelection ? machine.value : undefined;
    const code = keepSelection ? dock.value : undefined;
    machine.replaceChildren();
    dock.replaceChildren();
    if (!draft) {
      notice.textContent = '目前無法試排，請回到可編輯的草稿。';
      return;
    }
    const data = compareDraft(draft, key, code);
    const { order, machines, docks } = data;
    comparison = data.comparison;
    part('order').textContent = `${order.id} · 草稿 r${draft.revision} · ${order.quantity} 件`;
    for (const m of machines) machine.add(new Option(m.label, m.key));
    machine.value = data.machine.key;
    machine.disabled = !data.dock;
    for (const d of docks) dock.add(new Option(d, d));
    if (data.dock) {
      dock.value = data.dock;
      dock.disabled = false;
    } else {
      dock.add(new Option('無空位', ''));
      notice.textContent = '目前沒有空的機台停靠位。請先在布局編輯器騰出空位，才能比較移機或增設方案。';
    }

    const { rows } = comparison;
    const horizon = Math.max(order.dueMinutes, ...rows.map(r => r.completedMinutes ?? 0));
    const buttons = rows.map(row => optionCard(row, order.dueMinutes));
    const previews = new Map();
    function show(row) {
      buttons.forEach((btn, i) => btn.setAttribute('aria-pressed', String(rows[i] === row)));
      try {
        if (!previews.has(row)) previews.set(row, previewSchedule(draft, row));
        renderChart(chart, row, previews.get(row), horizon);
      } catch (error) {
        chart.replaceChildren(node('p', 'plan-late', `無法顯示甘特圖。${error.message}`));
      }
    }
    rows.forEach((row, i) => buttons[i].addEventListener('click', () => show(row)));
    cards.append(...buttons);
    const first = rows.find(r => r.recommended && feasible(r)) ?? rows.find(feasible);
    if (first) show(first);
    else notice.textContent = '沒有可行的排程，請先依各案提示修正草稿。';
    send.disabled = !rows.some(r => feasible(r) && !r.current);
  }

  function sync(force = false) {
    const draft = getDraft();
    if (!force && (draft === null ? previous === null : previous && planId(previous) === planId(draft)
      && previous.base === draft.base && previous.orderId === draft.orderId)) return false;
    const keepSelection = draft && previous?.id === draft.id;
    previous = draft;
    try {
      calculate(draft, keepSelection);
    } catch (error) {
      comparison = null;
      send.disabled = true;
      notice.textContent = `無法試算。${error.message}`;
    }
    return true;
  }
  machine.addEventListener('change', () => sync(true));
  dock.addEventListener('change', () => sync(true));
  send.addEventListener('click', () => {
    // 比較與點擊之間可能已由 Hermes 更新草稿，或使用者已套用另一份正式布局。
    if (sync() || !comparison || send.disabled) return;
    onCompare(comparison);
    notice.textContent = '已送至方案表，尚未變更草稿。';
  });
  sync();
  return { sync };
}
