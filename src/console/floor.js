import { factoryFloor, ticksToSeconds } from '../config.js';
import { machineStatusText } from '../machine-status.js';
import { completedOperations, sceneOperations } from './progress.js';
import { railGauge } from '../rail-modules.js';
import { catalog } from '../factory-layout.js';
import { equipment } from '../evidence.js';

const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const point = xy => xy.map(v => +v.toFixed(3)).join(' ');
const pad = n => String(n).padStart(2, '0');
const time = (tick, config) => {
  const s = Math.floor(ticksToSeconds(tick, config));
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map(pad).join(':');
};
const art = ({ type }) => (import.meta.env?.BASE_URL ?? '/') +
  (type === 'WIRE' ? 'wire-01-icon.webp' : `module-icons/${type.toLowerCase()}.webp`);
const armNames = {
  idle: '待機', offline: '未連通', accepted: '已接單', executing: '執行中', travel: '行進中',
  branch: '進出支軌', turntable: '轉盤定位', action: '取放料', tool: '換爪', wait: '等候',
};
const bins = { RAW: '原料', WIP: '暫存', FG: '成品' };

function rails(config) {
  const tracks = [], marks = [];
  for (const { paths, stop, rotor, oneWay } of config.layoutRails) {
    for (const path of paths) {
      tracks.push('M' + (stop ? [...path, stop.end] : path).map(point).join('L'));
      if (oneWay) {
        const [[x, z], [u, v]] = path;
        const angle = Math.atan2(v - z, u - x) * 180 / Math.PI;
        marks.push(`<path transform="translate(${(x + u) / 2} ${(z + v) / 2}) rotate(${angle})" d="M-.85 -.7L.75 0l-1.6 .7Z"/>`);
      }
    }
    if (rotor) marks.push(`<g transform="translate(${point(rotor)})" stroke="#70e8ff" fill="#092850">
      <circle r="${config.turntable.radiusM}" stroke-width=".17"/><circle r=".55" stroke-dasharray=".53 .33" stroke-width=".23"/></g>`);
    if (stop) marks.push(`<circle cx="${stop.p[0]}" cy="${stop.p[1]}" r=".4"/>`);
  }
  const path = tracks.join('');
  return `<g fill="none" stroke-linejoin="round">
    <path d="${path}" stroke="#5196c0" stroke-width="1.15" stroke-dasharray=".15 .75"/>
    <path d="${path}" stroke="#64dcff" stroke-width="${railGauge + .15}"/>
    <path d="${path}" stroke="#0c3158" stroke-width="${railGauge - .15}"/>
  </g><g fill="#aff5ff">${marks.join('')}</g>`;
}

function station([id, { x, z, yaw, dock, socket }]) {
  return `<g transform="translate(${x} ${z})" data-af-pick="${escape(id)}" role="button" tabindex="0">
    <rect x="-2.7" y="-4.1" width="5.4" height="6.5" fill="transparent"/>
    ${socket ? `<path d="M0 0L${point([dock[0] - x, dock[1] - z])}" stroke="currentColor" stroke-dasharray=".4 .3" stroke-width=".15"/>` : ''}
    <text y="-2.75" fill="white" textLength="5.1" lengthAdjust="spacingAndGlyphs">${escape(id)}</text>
    <g transform="rotate(${-yaw * 180 / Math.PI})" stroke="currentColor" fill="none" stroke-width=".15">
      <path d="M-2.05 -2h3.5l.6 .6V2h-4.1Z" fill="#0a3154"/>
      <path d="M-1.5 -1.38H.62v2.5H-1.5ZM1.15 -.98h.46m-.46 .53h.46m-.46 .53h.46M-1.1 1.58H.3"/>
      <circle cx="-.44" cy="-.13" r=".64" fill="currentColor" stroke="none"/>
    </g>
    <path class="af-corners" fill="none" stroke="#fff" stroke-width=".26" d="M-2.5 -1.3v-1h1M1.5 -2.3h1v1M2.5 1.4v1h-1M-1.5 2.4h-1v-1"/>
  </g>`;
}

// Keep real X/Z coordinates even if the draft is outside its current site.
export function floorDrawing(config, { width, depth } = factoryFloor) {
  const x = width / 2, z = depth / 2;
  let w = x + 4, h = z + 4;
  const include = ([a, b]) => { w = Math.max(w, Math.abs(a) + 4); h = Math.max(h, Math.abs(b) + 4); };
  for (const unit of Object.values({ ...config.stores, ...config.stations, ...config.fixtures })) include([unit.x, unit.z]);
  for (const arm of Object.values(config.armPlacements)) include(arm.position);
  for (const rail of config.layoutRails) rail.paths.forEach(line => line.forEach(include));
  return `<svg class="af-plan" viewBox="${-w} ${-h} ${w * 2} ${h * 2}" role="group" aria-label="設備平面圖，可選取機台"
      style="min-width:${Math.ceil(w * 15)}px;min-height:${Math.ceil(h * 15)}px"
      text-anchor="middle" font-family="ui-monospace, monospace" font-size="1.65" font-weight="600">
    <defs><pattern id="af-metres" patternUnits="userSpaceOnUse" width="5" height="5">
      <path d="M1 0v5M2 0v5M3 0v5M4 0v5M0 1h5M0 2h5M0 3h5M0 4h5" stroke="#356294" stroke-width=".04"/>
      <path d="M0 5V0H5" fill="none" stroke="#407cb8" stroke-width=".16"/>
    </pattern></defs>
    <g stroke="#72b7ef" stroke-width=".13" fill="none">
      <rect x="${-x}" y="${-z}" width="${width}" height="${depth}" fill="url(#af-metres)"/>
      <path d="M${-x} ${-z - 1}v-2m0 1h${width}m0 -1v2M${-x - 1} ${-z}h-2m1 0v${depth}m-1 0h2"/>
    </g>
    <g fill="#ade9ff" stroke="#09264a" stroke-width=".8" paint-order="stroke">
      <text y="${-z - 1.5}">${width} m</text><text transform="rotate(-90)" y="${-x - 1.5}">${depth} m</text>
    </g>
    ${rails(config)}
    ${Object.entries({ ...config.stores, ...config.fixtures }).map(([id, f]) => `<g transform="translate(${f.x} ${f.z})">
      <title>${escape(id)} · ${escape(f.label ?? (f.type === 'handoff' ? '交接台' : '換爪架'))}</title>
      <rect x="-2" y="-1.25" width="4" height="2.5" fill="#123f65" stroke="#77d4f6" stroke-width=".13"/>
      <text y=".5" fill="#caefff" textLength="3.5" lengthAdjust="spacingAndGlyphs">${escape(id)}</text></g>`).join('')}
    ${Object.entries(config.stations).map(station).join('')}
    ${Object.keys(config.armPlacements).map(id => `<g data-af-arm="${escape(id)}" pointer-events="none">
      <circle r="1.62" stroke="#092850" stroke-width=".22" fill="#ddfaff"/>
      <text y=".5" fill="#092850">${escape(id)}</text></g>`).join('')}
  </svg>`;
}

const detail = `<div class="af-job">
  <div><strong data-f="id"></strong><span data-f="work"></span></div>
  <p data-f="op"></p>
  <button type="button" data-af-inspect>開啟機內監控 ↗</button>
</div>`;
const edit = '<button type="button" data-af-edit>編輯布局 ↗</button>';

// 設備清冊：跟匯出的驗收紀錄同一份（evidence.js equipment）
export const unitRow = u => ({ id: u.id, label: catalog[u.type].label, network: (u.faces ?? [u]).map(f => f.network ?? '未連通').join(' ⇄ '),
  dock: (u.faces ?? [u]).map(f => f.dock ?? '—').join(' ⇄ ') });
const unitTable = units => `<section class="af-units" aria-label="設備清冊"><div class="af-head">設備清冊<small>${units.length} 項</small></div>
  <div class="af-units-scroll"><table><thead><tr><th scope="col">設備</th><th scope="col">路網</th><th scope="col">停靠位</th><th scope="col">型式</th></tr></thead>
  <tbody>${units.map(unitRow).map(u => `<tr><th scope="row">${escape(u.id)}</th><td>${escape(u.network)}</td><td>${escape(u.dock)}</td><td>${escape(u.label)}</td></tr>`).join('')}</tbody></table></div></section>`;

function drawing({ config: c, resources }, ids, units) {
  const floor = resources?.floor ?? factoryFloor;
  const arms = Object.keys(c.armPlacements);
  const row = (id, label) => `<div><span>${escape(label)}</span><b data-f="${escape(id)}"></b></div>`;
  const spec = ids.length ? `<div class="af-head">模組資料<select aria-label="檢視機台">${ids.map(id => `<option>${escape(id)}</option>`).join('')}</select></div>
    <div class="af-unit"><img alt=""><b data-f="label"></b></div>
    <dl>${Object.entries({ position: '座標 X / Z', dock: '路網 / 停靠位', count: '預排工序數', usage: '預排加工占比' })
      .map(([id, name]) => `<dt>${name}</dt><dd data-f="${id}"></dd>`).join('')}</dl>${detail}`
    : '<p class="af-none">目前布局尚無機台</p>';
  return `<div class="af-sheet">
    <section class="af-board">
      <div class="af-head">設備平面配置圖<small>TOP VIEW　/　m</small>${edit}</div>
      <div class="af-drawing">
        <div class="af-pan">${floorDrawing(c, floor)}</div>
        <span class="af-pan-hint">← 左右滑動檢視配置 →</span>
        <div class="af-key">
          <section><h3>機台狀態</h3><div class="af-swatches">
            ${['idle', 'processing', 'ready', 'gate', 'fault', 'offline'].map(s => `<span data-mode="${s}">${statusText(s)}</span>`).join('')}
          </div></section>
          <section><h3>搬運手臂</h3>${arms.map(id => row(id, id)).join('') || '尚無手臂'}</section>
          <section><h3>料倉占用</h3>${Object.entries(bins).map(([id, label]) => row(id, label)).join('')}</section>
        </div>
      </div>
      <div class="af-stamp"><span>${floor.width} × ${floor.depth} m</span><span>${ids.length} 台設備</span>
        <span>${c.layoutRails.length} 組軌道</span><span>${c.networks.length} 組路網</span></div>
    </section>
    <section class="af-spec">${spec}</section>
  </div>
  <section class="af-route" aria-label="依製程選取機台">${c.recipe.route.map((step, i) =>
    `<button type="button" data-af-step="${i}" ${step.machines.length ? '' : 'disabled'}>
      <small>${pad(i+1)}</small> ${escape(step.title)}${step.machines.length ? '' : ' · 缺機台'}</button>`).join('')}</section>${unitTable(units)}`;
}

function shop({ config }, ids) {
  const cells = ids.map(id => {
    const unit = config.stations[id];
    return `<button type="button" data-af-pick="${escape(id)}">
      <span><b>${escape(id)}</b><small>${escape(unit.label)}</small></span>
      <img src="${escape(art(unit))}" alt=""><strong></strong><em></em>
    </button>`;
  });
  return `<section class="af-tally" aria-label="工單進度">
    ${Object.entries({ steps: '工序進度', done: '成品入庫', busy: '運行機台', ready: '待收料', slack: `交期 ${config.order.dueMinutes} 分` })
    .map(([id, label]) => `<div>${label}<strong data-f="${id}"></strong></div>`).join('')}
  </section>${ids.length ? `<section class="af-cells" aria-label="選機台查看作業">${cells.join('')}</section>${detail}`
    : `<div class="af-none">目前布局尚無機台 ${edit}</div>`}`;
}

function statusText(status) {
  const labels = { gate: '待確認', ready: '待收料', offline: '未連通' };
  return labels[status] ?? machineStatusText(status);
}

const mode = (station, machine) => machine.status === 'idle' && station.socket === null ? 'offline' : machine.status;
const text = (node, value) => { if (node.textContent !== value) node.textContent = value; };
function attr(node, name, value) {
  if (node.getAttribute(name) !== String(value)) node.setAttribute(name, String(value));
}

// Only count finished operations after the exit gate has been acknowledged.
export function shopTotals({ config, sim, state }) {
  const machines = Object.values(state.machines);
  const count = status => machines.filter(m => m.status === status).length;
  const margin = config.order.dueMinutes - sim.stats?.completedAtMinutes;
  const slack = !sim.stats ? '尚無排程' : sim.stats.piecesIsolated ? '含隔離件'
    : `${margin < 0 ? '晚交' : '餘裕'} ${Math.abs(margin).toFixed(1)} 分`;
  return {
    steps: sim.stats ? `${completedOperations(sim, state)} / ${sceneOperations(sim).length}` : '—',
    done: `${state.stock.FG} / ${config.order.quantity}`,
    busy: `${count('processing')} / ${machines.length}`, ready: `${count('ready')} 台`, slack,
  };
}

function jobText({ config, sim, state }, id, jobs) {
  const machine = state.machines[id];
  if (machine.faultCode) return '異常代碼 ' + machine.faultCode;
  if (!sim.stats) return '尚無排程';
  const current = jobs.find(o => o.piece === machine.piece);
  const op = current ?? jobs.find(o => o.start >= state.tick);
  if (!op) return jobs.length ? '本機預排作業已結束' : '本單未派工';
  const title = config.recipe.route[op.index - 1].title;
  return `${current ? '預排' : '下一件'}　${op.piece} · ${title}　${time(op.start, config)} – ${time(op.end, config)}`;
}

// Cache the panel and its bindings across playback ticks and page switches.
function panel(root, view, data) {
  const { config, sim } = data, ids = Object.keys(config.stations);
  const operations = sceneOperations(sim);
  const jobs = new Map(ids.map(id => [id, operations.filter(op => op.station === id)]));
  const isPlan = view === 'C', units = isPlan ? equipment(data.layout) : [];
  root.innerHTML = (isPlan ? drawing : shop)(data, ids, units);
  const fields = new Map([...root.querySelectorAll('[data-f]')].map(el => [el.dataset.f, el]));
  const show = values => Object.entries(values).forEach(([key, value]) => text(fields.get(key), value));
  const picks = [...root.querySelectorAll('[data-af-pick]')].map(el =>
    ({ el, id: el.dataset.afPick, status: el.querySelector('strong'), piece: el.querySelector('em') }));
  const arms = root.querySelectorAll('[data-af-arm]'), steps = root.querySelectorAll('[data-af-step]');
  const select = root.querySelector('select'), editButton = root.querySelector('[data-af-edit]');
  const image = root.querySelector('.af-unit img'), inspect = root.querySelector('[data-af-inspect]');
  return { config, sim, ids, paint(input, selected) {
    const { state, canEdit = true, canInspect = true } = input;
    if (editButton && editButton.hidden === canEdit) editButton.hidden = !canEdit;
    if (inspect && inspect.hidden === canInspect) inspect.hidden = !canInspect;
    for (const { el, id, status, piece } of picks) {
      const machine = state.machines[id], kind = mode(config.stations[id], machine);
      const label = statusText(kind);
      attr(el, 'data-mode', kind.startsWith('awaiting_') ? 'gate' : kind);
      attr(el, 'aria-pressed', selected === id);
      if (isPlan) attr(el, 'aria-label', id + ' ' + label);
      else { text(status, label); text(piece, machine.piece ?? '—'); }
    }
    if (isPlan) {
      for (const el of arms) {
        const id = el.dataset.afArm, arm = state.arms[id];
        attr(el, 'transform', `translate(${point(arm.position)})`);
        text(fields.get(id), armNames[arm.status] ?? arm.status);
      }
      for (const id of Object.keys(bins)) text(fields.get(id), `${state.stock[id]} / ${config.stockCapacity[id]}`);
      steps.forEach((el, i) => attr(el, 'aria-pressed', config.recipe.route[i].machines.includes(selected)));
    } else show(shopTotals(input));
    if (!selected) return;
    const unit = config.stations[selected], machine = state.machines[selected], tasks = jobs.get(selected);
    if (isPlan) {
      if (select.value !== selected) select.value = selected;
      attr(image, 'src', art(unit));
      const busy = tasks.reduce((sum, task) => sum + task.end - task.start, 0), seat = units.find(u => u.id === selected);
      show({
        label: unit.label, position: `${unit.x} / ${unit.z} m`,
        dock: [seat.dock && `${seat.network} / ${seat.dock}`, !unit.socket && '未連通'].filter(Boolean).join(' · '),
        count: sim.stats ? tasks.length + ' 道' : '—',
        usage: sim.durationTicks ? (100 * busy / sim.durationTicks).toFixed(1) + '%' : '—',
      });
    }
    show({ id: selected, work: [machine.piece, statusText(mode(unit, machine))].filter(Boolean).join(' · '),
      op: jobText(input, selected, tasks) });
  } };
}

export function mountFloor({ blueprint, wall, onInspect, onEdit }) {
  const roots = { C: blueprint, E: wall }, panels = {};
  let selected, current, latest;
  function choose(id) {
    if (!current.ids.includes(id)) return;
    selected = id;
    current.paint(latest, selected);
  }
  blueprint.classList.add('af-blueprint');
  wall.classList.add('af-wall');
  blueprint.addEventListener('change', e => { if (e.target.matches('select')) choose(e.target.value); });
  blueprint.addEventListener('keydown', e => {
    if (e.target.matches('[data-af-pick]') && [' ', 'Enter'].includes(e.key)) {
      e.preventDefault();
      choose(e.target.dataset.afPick);
    }
  });
  for (const root of Object.values(roots)) root.addEventListener('click', e => {
    const el = e.target.closest('button, [data-af-pick]');
    if (!el) return;
    if (el.hasAttribute('data-af-inspect') && latest.canInspect !== false) onInspect(selected);
    else if (el.hasAttribute('data-af-edit') && latest.canEdit !== false) onEdit();
    else if (el.dataset.afPick) choose(el.dataset.afPick);
    else if (el.dataset.afStep) {
      const ids = current.config.recipe.route[el.dataset.afStep].machines;
      choose(ids[(ids.indexOf(selected) + 1) % ids.length]);
    }
  });
  return { update(view, data) {
    if (!roots[view]) return;
    latest = data;
    if (panels[view]?.config !== data.config || panels[view].sim !== data.sim) {
      panels[view] = panel(roots[view], view, data);
    }
    current = panels[view];
    if (!current.ids.includes(selected)) selected = current.ids[0];
    current.paint(data, selected);
  } };
}
