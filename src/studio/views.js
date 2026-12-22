import { ORDERS, factoryFloor } from '../config.js';
import { floorMap } from './floor-map.js';
import { time } from './model.js';
import { twin } from './twin.js';

const art = name => {
  const key = name.toLowerCase();
  if (typeof __STUDIO_ICONS__ === 'object') return __STUDIO_ICONS__[key];
  const path = key === 'wire' ? 'wire-01-icon.webp' : `module-icons/${key}.webp`;
  return import.meta.env.BASE_URL + path;
};
export const choices = {
  A: ['數位中控', '產線總覽', 'LINE OVERVIEW'],
  B: ['排程工坊', '工單試排', 'PRODUCTION PLAN'],
  C: ['工程藍圖', '產線配置', 'LAYOUT ENGINEERING'],
  D: ['視覺品管', '機內辨識驗證', 'VISION INSPECTION'],
  E: ['現場看板', '機台稼動看板', 'SHOP FLOOR'],
};
const pad = n => String(n).padStart(2, '0');
const iconPaths = {
  play: 'M6 4 19 12 6 20Z', pause: 'M8 5V19M16 5V19', reset: 'M4 5V11H10M4 11A8 8 0 1 1 6 17',
  star: 'M12 2 15 8 22 9 17 14 18 21 12 18 6 21 7 14 2 9 9 8Z',
  grid: 'M3 3H10V10H3ZM14 3H21V10H14ZM3 14H10V21H3ZM14 14H21V21H14Z',
  box: 'M2 7 12 2 22 7 22 17 12 22 2 17ZM2 7 12 12 22 7M12 12V22M7 5 17 10',
  steps: 'M3 5H12M8 12H21M3 19H15', arrow: 'M4 12H20M14 6 20 12 14 18',
};
export const icon = key => `<svg width="18" height="18" aria-hidden="true" viewBox="0 0 24 24" fill="${key === 'play' ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="${iconPaths[key]}"/></svg>`;
export const slack = margin => `${margin < 0 ? '晚交' : '餘裕'} ${Math.abs(margin).toFixed(1)} 分`;
export const title = (view, s) => `
  <div class="title">
    <div><div class="overline">${choices[view][2]}</div><h1>${choices[view][1]}</h1></div>
    ${view === 'D' ? '<span class="flag">P6 驗收集 · 未接相機</span>' : `
      <div class="order">
        <label for="order">模擬訂單</label>
        <select id="order">${Object.values(ORDERS).map(o => `<option value="${o.id}" ${o === s.order ? 'selected' : ''}>${o.id}　${o.recipe.title} × ${o.quantity}</option>`).join('')}</select>
      </div>
    `}
  </div>`;

export const transport = (s, clock) => `
  <section class="panel playback" aria-label="模擬回放">
    <button id="play" class="action"></button><button id="start" title="回到起點" aria-label="回到起點">${icon('reset')}</button>
    <select id="speed" aria-label="回放倍率">${[30,120,600,1800].map(n => `<option value="${n}" ${clock.rate === n ? 'selected' : ''}>${n}×</option>`).join('')}</select>
    <div class="seek"><b data-bind="time"></b><input id="tick" aria-label="模擬時間" type="range" min="0" max="${s.run.durationTicks}" value="${clock.tick}"><span>${time(s.run.durationTicks)}</span></div>
  </section>`;

const metrics = (s, wall = false) => `
  <section class="metrics panel" aria-label="工單進度">
    <div><span>工序進度</span><strong><b data-bind="steps"></b><small> / ${s.operations.length}</small></strong><i class="bar"></i></div>
    <div><span>成品入庫</span><strong><b data-bind="done"></b><small> / ${s.order.quantity} 件</small></strong></div>
    <div><span>運行機台</span><strong><b data-bind="busy"></b><small> / ${s.ids.length} 台</small></strong></div>
    <div><span>${wall ? '待收料' : '預計完工'}</span><strong>${wall ? '<b data-bind="ready"></b><small> 台</small>' : s.row.completedMinutes + '<small> 分</small>'}</strong></div>
    <div class="${s.margin < 0 ? 'late' : 'good'}"><span>交期 ${s.order.dueMinutes} 分</span><strong>${s.margin < 0 ? '晚交' : '餘裕'} ${Math.abs(s.margin).toFixed(1)}<small> 分</small></strong></div>
  </section>`;

const list = (s, wall = false) => s.ids.map(id => {
  const machine = s.config.stations[id];
  return `<button data-machine="${id}" class="station">
    <i class="lamp"></i><span><b>${id}</b><small>${machine.label}</small></span>
    ${wall ? `<img alt="" src="${art(machine.type)}">` : ''}
    <span class="status"></span><span class="piece"></span>
  </button>`;
}).join('');

const detail = `<section class="detail" aria-live="polite">
  <div class="summary"><b data-bind="machine"></b><span data-bind="work"></span></div>
  <p data-bind="op"></p>
</section>`;

export function overview(s) {
  return `${metrics(s)}
    <div class="overview">
      <section class="panel stage">
        <div class="panel-title"><h2>${icon('box')}出廠布局</h2><span class="code">${s.config.layoutRails.length} 組軌道　2 支手臂</span></div>
        <div class="projection">${twin(s.config, art)}</div>
        <div class="caption"><span><i></i>運行中</span><span><i></i>待收料</span><span><i></i>待機</span><button data-view="B">比較排程 ${icon('arrow')}</button></div>
      </section>
      <section class="panel machines">
        <div class="panel-title"><h2>${icon('grid')}機台狀態</h2><span>工件</span></div>
        ${list(s)}${detail}
      </section>
    </div>`;
}

export function blueprint(s) {
  return `<div class="blueprint">
    <div class="drawing">
      <section class="panel board">
        <div class="panel-title"><h2>設備平面配置圖</h2><span class="code">TOP VIEW　/　m</span><span class="swipe">左右滑動檢視</span></div>
        <div class="pan">${floorMap(s.config)}</div>
        <div class="stamp"><span>AF–01　/　出廠布局</span><span>${factoryFloor.width} × ${factoryFloor.depth} m</span><span>${s.ids.length} 台設備</span><span>${s.config.networks.length} 組路網</span></div>
      </section>
      <section class="panel spec">
        <div class="panel-title"><h2>模組資料</h2><select id="pick" aria-label="檢視模組">${s.ids.map(id => `<option>${id}</option>`).join('')}</select></div>
        <div class="module"><img id="module" alt=""><b data-bind="label"></b></div>
        <dl class="details">
          <dt>座標 X / Z</dt><dd data-bind="position"></dd><dt>接軌位置</dt><dd data-bind="dock"></dd>
          <dt>工序數</dt><dd data-bind="count"></dd><dt>預排加工占比</dt><dd data-bind="usage"></dd>
        </dl>${detail}
      </section>
    </div>
    <div class="route panel">${s.config.recipe.route.map((step, idx) => `<button data-machine="${step.machines[0]}"><small>${pad(idx+1)}</small>${step.title}</button>`).join('')}</div>
  </div>`;
}

export function wall(s) {
  return `${metrics(s, true)}
    <section class="wall" aria-label="選機台查看作業">${list(s, true)}</section>${detail}`;
}

export function machineArt(s, id) {
  return art(s.config.stations[id].type);
}

// Show scheduled processing only, not handoff, transport or MES confirmations.
export function planner(s, all) {
  const endMinutes = Math.ceil(Math.max(s.run.durationTicks / 600, s.order.dueMinutes) / 30) * 30;
  const position = ticks => ticks / (600 * endMinutes) * 100;
  const route = s.order.recipe.route;
  return `<div class="plan">
    <div class="choice-grid">${all.map(({row, margin}) => `
      <button class="choice" data-option="${row.index}" aria-pressed="${row.index === s.row.index}">
        <span class="summary"><span class="code">方案 ${pad(row.index+1)}</span>${row.recommended ? '<b class="flag">規則推薦</b>' : ''}</span>
        <b>${row.label}</b>
        <div class="summary"><strong>${row.completedMinutes.toFixed(1)}<small> 分</small></strong><b class="${margin < 0 ? 'late' : 'good'}">${slack(margin)}</b></div>
        <small>改動 ${row.changes} 處　/　增購估價 ${row.purchaseTotal} 萬元</small>
      </button>`).join('')}</div>
    <div class="panel chart">
      <div class="panel-title"><h2>${icon('steps')}${s.row.label}</h2><span>虛線為交期 ${s.order.dueMinutes} 分　·　點色條跳到加工</span><span class="swipe">左右滑動檢視</span></div>
      <div class="pan"><div class="schedule" style="--span:${100 / (endMinutes / 30)}%">
        <div class="axis">${Array.from({length: endMinutes/30 + 1}, (_, n) => `<span>${n*30}</span>`).join('')}</div>
        ${s.ids.map(id => `<div class="lane"><b>${id}</b><div>${s.operations.filter(op => op.station === id).map(op => {
          const hint = `${id} · ${op.piece} ${route[op.index - 1].title} · ${time(op.start)}–${time(op.end)}`;
          return `<button aria-label="${hint}" title="${hint}" data-jump="${op.start}" style="left:${position(op.start)}%;width:${position(op.end - op.start)}%;--piece:var(--p${Number(op.piece.slice(1))})"></button>`;
        }).join('')}</div></div>`).join('')}
        <div class="markers" style="--end:${endMinutes*600}"><i class="due" style="left:${s.order.dueMinutes / endMinutes * 100}%"></i><i class="now"></i></div>
      </div></div>
      <div class="chart-foot"><div>${s.run.pieces.map((p,i) => `<span><i style="background:var(--p${i+1})"></i>${p.id}</span>`).join('')}</div><span data-bind="task"></span></div>
    </div>
    <p class="plan-caveat">${s.order.id === 'SO-001' ? '出廠方案採舊版路由，改動後採通用路網。工時差含模型差異。' : '本單不需要特徵加工，沿用現有布局即可。'}僅試算，未計移機與校正工時，不變更原草稿。</p>
  </div>`;
}
