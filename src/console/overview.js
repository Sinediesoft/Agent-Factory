import { machineLampState, machineStatusText } from '../machine-status.js';
import { sceneOperations } from './progress.js';

const $ = id => document.getElementById(id);
function put(el, value) {
  const text = String(value);
  if (el.textContent !== text) el.textContent = text;
}

// 指標與機台列只看場景。歷史批次的訂單、辨識與甘特圖另由看板選單決定。
export function sceneSummary(config, sim) {
  const minutes = sim.stats?.completedAtMinutes;
  const due = config.order.dueMinutes;
  const delta = minutes == null || due == null ? null : minutes - due;
  return {
    finish: minutes?.toFixed(1) ?? '—',
    due: due == null ? '未設交期' : '交期 ' + due + ' 分',
    late: delta > 0,
    margin: delta == null ? '—' : sim.stats.piecesIsolated ? '含隔離件' : delta === 0 ? '準時' :
      (delta > 0 ? '晚交 ' : '提早 ') + (Math.abs(delta) < .05 ? '<0.1' : Math.abs(delta).toFixed(1)) + ' 分',
    quantity: config.recipe.quantity,
    steps: sim.stats ? sceneOperations(sim).length : config.recipe.quantity * config.recipe.route.length,
  };
}

export function renderSceneSummary(config, sim, source) {
  const summary = sceneSummary(config, sim);
  put($('scene-source'), source);
  put($('machine-total'), Object.keys(config.stations).length);
  put($('scene-finish'), summary.finish);
  put($('scene-due'), summary.due);
  put($('scene-margin'), summary.margin);
  $('scene-margin').dataset.late = String(summary.late);
  put($('piece-goal'), summary.quantity);
  put($('step-goal'), summary.steps);
}

// 每台機器保留同一顆按鈕，更新燈號或工件時不打斷鍵盤焦點。
let lastConfig, rows;
export function renderStations(config, machines, selected) {
  if (config !== lastConfig) {
    lastConfig = config;
    rows = Object.entries(config.stations).map(([id, station]) => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'machine-status-row';
      row.dataset.machine = id;
      row.innerHTML = '<i aria-hidden="true"></i><span><b></b><small></small></span><span class="machine-status-value"></span><b></b>';
      const [dot, name, status, piece] = row.children;
      put(name.firstElementChild, id);
      put(name.lastElementChild, station.label ?? station.type);
      return {row, dot, status, piece, id, station};
    });
    $('machine-status-list').replaceChildren(...rows.map(r => r.row));
  }
  let running = 0;
  for (const {row, dot, status, piece, id, station} of rows) {
    const machine = machines[id];
    if (machine.status === 'processing') running++;
    const lamp = machineLampState(machine.status) ?? 'off';
    if (row.dataset.lamp !== lamp) {
      row.dataset.lamp = lamp;
      dot.className = 'machine-light ' + lamp;
    }
    if (row.getAttribute('aria-pressed') !== String(selected === id)) row.setAttribute('aria-pressed', String(selected === id));
    const text = machineStatusText(machine.status, station.type);
    const title = '查看 ' + id + ' 機內監視 · ' + text;
    if (row.title !== title) row.title = title;
    put(status, machine.status === 'ready' ? '待收料' : text);
    put(piece, machine.piece ?? '—');
  }
  put($('machines-running'), running);
}
