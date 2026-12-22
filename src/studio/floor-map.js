import { factoryFloor } from '../config.js';
import { machineStatusText } from '../machine-status.js';
import { railGauge } from '../rail-modules.js';

// Default studio floor, in metres. SVG x/y are simulation X/Z, including arm movement.
const { width, depth } = factoryFloor;
const x0 = -width / 2, z0 = -depth / 2;
const point = xy => xy.map(value => +value.toFixed(3)).join(' ');
const repeat = (count, draw) => Array.from({ length: count }, (_, i) => draw(i)).join('');
const escape = id => id.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
const label = (x, y, text, attrs = '') => `<text x="${x}" y="${y}" ${attrs}>${text}</text>`;

function grid() {
  const lines = step => repeat(2 * Math.floor(width / step / 2) + 1,
    i => `M${(i - Math.floor(width / step / 2)) * step} ${z0}v${depth}`)
    + repeat(depth / step + 1, i => `M${x0} ${z0 + i * step}h${width}`);
  return `<g fill="none" stroke="#66b9fa">
    <path d="${lines(1)}" stroke-width=".05" opacity=".15"/>
    <path d="${lines(5)}" stroke-width=".08" opacity=".32"/>
    <rect x="${x0}" y="${z0}" width="${width}" height="${depth}" stroke-width=".13"/>
    <path stroke-width=".11" d="M-32.5 -26v-2.5m0 1.25h65m0 -1.25v2.5M-33.5 -25H-36m1.25 0v50m-1.25 0h2.5"/>
    <path stroke-width=".24" d="M-33 -26.75l1 -1M32 -26.75l1 -1M-35.25 -24.5l1 -1M-35.25 25.5l1 -1"/>
    <path stroke-width=".27" stroke="#8bdefd" d="M-32.5 -22v-3h3M29.5 -25h3v3M32.5 22v3h-3M-29.5 25h-3v-3"/>
  </g>
  <g text-anchor="middle" fill="#a3e6ff" stroke="#092850" stroke-width=".9" paint-order="stroke">
    ${label(0, -26.7, width + ' m')}
    ${label(0, -34.2, depth + ' m', 'transform="rotate(-90)"')}
  </g>`;
}

function rails(config) {
  const tracks = [], joints = [], arrows = [];
  for (const { paths, stop, rotor, oneWay } of config.layoutRails) {
    for (const path of paths) {
      tracks.push('M' + (stop ? [...path, stop.end] : path).map(point).join('L'));
      if (oneWay) {
        const [[x, z], [u, v]] = path;
        const angle = Math.atan2(v - z, u - x) * 180 / Math.PI;
        arrows.push(`<path transform="translate(${(x + u) / 2} ${(z + v) / 2}) rotate(${angle})" d="M-.9 -.75L.75 0l-1.65 .75Z"/>`);
      }
    }
    if (rotor) joints.push(`<g transform="translate(${point(rotor)})" fill="#092850" stroke="#70e8ff">
      <circle r="${config.turntable.radiusM}" stroke-width=".17"/><circle r=".55" stroke-dasharray=".53 .33" stroke-width=".23"/>
      <circle r=".15" fill="#70e8ff" stroke="none"/></g>`);
    if (stop) joints.push(`<circle cx="${stop.p[0]}" cy="${stop.p[1]}" r=".4" fill="#91e6ff" stroke="#092850" stroke-width=".18"/>`);
  }
  const path = tracks.join('');
  return `<g fill="none" stroke-linejoin="round">
    <path d="${path}" stroke="#4a94c5" stroke-width="1.15" stroke-dasharray=".15 .75"/>
    <path d="${path}" stroke="#64dcff" stroke-width="${railGauge + .15}"/>
    <path d="${path}" stroke="#0c3158" stroke-width="${railGauge - .15}"/>
  </g><g fill="#9fefff">${arrows.join('')}</g>${joints.join('')}`;
}

function machine([id, { x, z, yaw }]) {
  const name = escape(id);
  return `<g transform="translate(${x} ${z})" data-machine="${name}" role="button" tabindex="0" aria-label="${name}" aria-pressed="false">
    <rect x="-2.7" y="-4.05" width="5.4" height="6.5" fill="transparent"/>
    ${label(0, -2.75, name, 'fill="#f3fdff" font-size="1.65" text-anchor="middle" textLength="5.1" lengthAdjust="spacingAndGlyphs"')}
    <g transform="rotate(${-yaw * 180 / Math.PI})" stroke="currentColor" fill="none" stroke-width=".15">
      <path class="af-frame" d="M-2.05 -2h3.5l.6 .6V2h-4.1Z"/>
      <path d="M-1.5 -1.38H.62v2.5H-1.5ZM1.15 -.98h.46m-.46 .53h.46m-.46 .53h.46M-1.1 1.58H.3"/>
      <circle cx="-.44" cy="-.13" r=".64" fill="currentColor" stroke="none"/>
    </g>
    <path class="af-corners" fill="none" stroke="#f8ffff" stroke-width=".26" d="M-2.5 -1.3v-1h1M1.5 -2.3h1v1M2.5 1.4v1h-1M-1.5 2.4h-1v-1"/>
  </g>`;
}

const storeNames = { RAW: '原料', WIP: '暫存', FG: '成品' };
const armNames = {
  idle: '待機', offline: '未接軌', accepted: '已接單', executing: '執行中', travel: '行進中',
  branch: '進出支軌', turntable: '轉盤定位', action: '取放料', tool: '換爪', wait: '等候',
};

function legend(config) {
  const heading = (y, zh, en) => `<path stroke="#4d8fc1" stroke-width=".1" d="M36 ${y + 1.35}h20"/>
    ${label(36, y, zh, 'font-size="1.85"')}${label(56, y, en, 'text-anchor="end" font-size="1.35" fill="#83c7ee"')}`;
  return `<g fill="#f1f9ff">
    <path stroke="#4d8fc1" stroke-width=".1" d="M34 -27v52"/>
    ${heading(-23, '機台狀態', 'STATION')}
    ${['待機', '運行中', '待收料', '已選取'].map((name, i) => `<g transform="translate(${37 + (i % 2) * 10} ${-18.25 + Math.floor(i / 2) * 4})">
      ${i === 3 ? '<path fill="none" stroke="white" stroke-width=".2" d="M-1 -.3V-1h.7M.3 -1H1v.7M1 .3V1H.3M-.3 1H-1V.3"/>'
        : `<rect x="-.75" y="-.75" width="1.5" height="1.5" fill="${['#5edaff', '#ffb551', '#7afacb'][i]}"/>`}
      ${label(2, .56, name)}</g>`).join('')}
    ${heading(-8.3, '搬運手臂', 'ROBOT')}
    ${Object.keys(config.armPlacements).map((id, i) => `<g transform="translate(36 ${-3.25 + i * 4.3})">
      ${label(0, 0, escape(id), 'fill="#a6eaff"')}${label(20, 0, '待機', `text-anchor="end" data-arm-state="${escape(id)}"`)}
    </g>`).join('')}
    ${heading(7.3, '料倉占用', 'STOCK')}
    ${Object.keys(storeNames).map((id, i) => `<g transform="translate(36 ${12.5 + i * 4.8})">
      ${label(0, 0, storeNames[id])}
      ${repeat(config.stockCapacity[id], j => `<rect data-bin="${id}" x="${5.1 + j * 1.48}" y="-1.45" width="1.1" height="1.66" fill="#23547f"/>`)}
      ${label(20, 0, '—', `text-anchor="end" data-total="${id}"`)}
    </g>`).join('')}
  </g>`;
}

export function floorMap(config) {
  return `<svg class="af-map" xmlns="http://www.w3.org/2000/svg" width="100%" viewBox="-37 -29 96 56"
    role="group" aria-label="出廠布局平面圖，可選取機台" font-family="ui-monospace, monospace" font-size="1.65" font-weight="600">
    <style>
      .af-map [data-machine] { cursor:pointer; color:#5edaff }
      .af-map .af-frame { fill:#10406c }
      .af-map [data-status="processing"] { color:#ffb551 }
      .af-map [data-status="processing"] .af-frame { fill:#67472c }
      .af-map [data-status="ready"] { color:#7afacb }
      .af-map [data-status="ready"] .af-frame { fill:#125855 }
      .af-map [data-status="fault"] { color:#ff8080 }
      .af-map .af-corners { visibility:hidden }
      .af-map :is([aria-pressed="true"], [data-machine]:hover, [data-machine]:focus-visible) .af-corners { visibility:visible }
    </style>
    ${grid()}${rails(config)}
    <g fill="#96cbed" text-anchor="middle">
      ${label(0, -.35, '共軌主環', 'letter-spacing=".25"')}
      ${label(0, 1.7, 'MAIN LOOP', 'letter-spacing=".23" font-size="1.15"')}
      ${label(-26, 7.5, '停靠區')}
      ${label(23.2, -15, '線割')}
      ${label(23.2, -.5, '放電')}
    </g>
    ${Object.entries(config.stores).map(([id, { x, z }]) => `<g transform="translate(${x} ${z})">
      <rect x="-2" y="-1.25" width="4" height="2.5" fill="#123f65" stroke="#77d4f6" stroke-width=".13"/>
      ${label(0, .53, escape(id), 'text-anchor="middle" fill="#caefff"')}
    </g>`).join('')}
    ${Object.entries(config.stations).map(machine).join('')}
    ${Object.entries(config.armPlacements).map(([id, { position }]) => `<g data-arm="${escape(id)}" transform="translate(${point(position)})" pointer-events="none">
      <circle r="1.62" stroke="#092850" stroke-width=".22" fill="#ddfaff"/>
      ${label(0, .5, escape(id), 'text-anchor="middle" fill="#092850" font-size="1.5"')}
    </g>`).join('')}
    ${legend(config)}
  </svg>`;
}

// Update only changed marks so seeking or playing doesn't replace a focused station.
export function updateFloorMap(svg, state, selectedId) {
  for (const node of svg.querySelectorAll('[data-machine]')) {
    const id = node.dataset.machine, { status } = state.machines[id];
    if (node.dataset.status !== status) {
      node.dataset.status = status;
      node.setAttribute('aria-label', id + ' ' + machineStatusText(status));
    }
    const selected = String(id === selectedId);
    if (node.getAttribute('aria-pressed') !== selected) node.setAttribute('aria-pressed', selected);
  }
  for (const node of svg.querySelectorAll('[data-arm]')) {
    const arm = state.arms[node.dataset.arm];
    node.setAttribute('transform', `translate(${point(arm.position)})`);
    const text = svg.querySelector(`[data-arm-state="${arm.id}"]`);
    const status = armNames[arm.status] ?? arm.status;
    if (text.textContent !== status) text.textContent = status;
  }
  for (const node of svg.querySelectorAll('[data-total]')) {
    const id = node.dataset.total, count = state.stock[id];
    const bins = svg.querySelectorAll(`[data-bin="${id}"]`);
    const display = count + '/' + bins.length;
    if (node.textContent === display) continue;
    node.textContent = display;
    bins.forEach((bin, i) => bin.setAttribute('fill', i < count ? '#72e3ff' : '#23547f'));
  }
}
