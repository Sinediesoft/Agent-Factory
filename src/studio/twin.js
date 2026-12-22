// Axonometric view of the shipped layout. Project real rail vertices and arm positions, using the project's GLB thumbnails.
const point = ([x, z]) => [444 + 14.6 * x - 7.9 * z, 294 + 3.5 * x + 6.1 * z].map(Math.round);
const translate = p => 'translate(' + point(p).join(' ') + ')';
const image = (src, width, x, y) => `<image href="${src}" width="${width}" height="${width * 168 / 264}" x="${x}" y="${y}"/>`;
const machine = ([id, { x, z, type }], url) => `
  <g transform="${translate([x, z])}" data-machine="${id}" role="button" aria-label="${id}" tabindex="0">
    <path class="pad" d="M-60 4 -14 -18 58 -1 14 22Z" fill="#193443" stroke="currentColor"/>
    ${image(url(type), 135, -72, -69)}
    <g class="tag" transform="translate(0 -80)">
      <rect x="-37" y="-11" width="74" height="21" rx="4" stroke="currentColor" fill="#0a1723"/>
      <circle cx="-28" r="3" fill="currentColor"/>
      <text x="4" y="4" fill="#edf6ff">${id}</text>
    </g>
  </g>`;

export function twin(config, url) {
  const tracks = config.layoutRails.flatMap(r => r.paths.map(path =>
    'M' + (r.stop ? [...path, r.stop.end] : path).map(point).join('L'))).join('');
  const joint = p => `<g transform="${translate(p)}"><ellipse rx="19" ry="10" fill="#223f54" stroke="#96aabb"/>
    <ellipse rx="11" ry="5.5" fill="#0e2031" stroke="#43c9fc"/><ellipse rx="5" ry="2.5" fill="#67e9ff"/></g>`;
  const bins = Object.entries(config.stores).map(([id, p]) => `
    <g transform="${translate([p.x, p.z])}">
      <path d="M-31 -10 0 -21 32 -13 4 -1Z" fill="#90acbb"/>
      <path d="M-31 -10 4 -1 4 14 -31 5Z" fill="#496476"/>
      <path d="M4 -1 32 -13 32 2 4 14Z" fill="#314960"/>
      <path d="M-21 -4 0 1M-21 0 0 5M-21 4 0 9" stroke="#9eb5bd"/>
      <text y="32" fill="#c0d8e8">${id} · <tspan data-stock="${id}"></tspan></text>
    </g>`).join('');
  return `<svg class="twin" width="100%" viewBox="0 -25 900 531" role="group" aria-label="出廠產線軌道與機台，選取機台查看工序">
    <defs>
      <pattern id="grid" width="4" height="4" patternTransform="matrix(14.6 3.5 -7.9 6.1 444 294)" patternUnits="userSpaceOnUse">
        <path d="M4 0H0V4" stroke="#81bcf2" opacity=".18" stroke-width=".08" fill="none"/>
        <circle r=".13" fill="#81bcf2" opacity=".45"/>
      </pattern>
      <linearGradient id="rail" x2="0" y2="1">
        <stop stop-color="#87acc7"/><stop offset=".55" stop-color="#4d758b"/><stop offset="1" stop-color="#95b4c6"/>
      </linearGradient>
      <path id="track" d="${tracks}"/>
    </defs>
    <rect y="-25" width="900" height="531" fill="url(#grid)"/>
    <g stroke-linejoin="round" stroke-linecap="round" fill="none">
      <use href="#track" transform="translate(0 5)" stroke="#070f1b" stroke-width="15"/>
      <use href="#track" stroke="#284458" stroke-width="16"/>
      <use href="#track" stroke="#688397" stroke-width="15" stroke-dasharray="1 7"/>
      <use href="#track" stroke="url(#rail)" stroke-width="11"/>
      <use href="#track" stroke="#103247" stroke-width="7"/>
      <use href="#track" stroke="#4ac6ef" stroke-width="1.25"/>
    </g>
    ${config.layoutRails.filter(r => r.rotor).map(r => joint(r.rotor)).join('')}
    ${bins}
    ${Object.entries(config.stations).map(pair => machine(pair, url)).join('')}
    ${Object.keys(config.armStart).map(id => `<g class="car" data-car="${id}">
      <ellipse rx="26" ry="11" stroke="#ffbd5a" fill="#5c421b"/>
      ${image(url('robot'), 88, -32, -48)}
      <rect x="-33" y="-44" width="26" height="17" rx="3" fill="#fbc45d"/>
      <text x="-20" y="-31" fill="#281800">${id}</text>
    </g>`).join('')}
  </svg>`;
}

export function paintTwin(svg, state) {
  for (const node of svg.querySelectorAll('[data-car]')) {
    node.setAttribute('transform', translate(state.arms[node.dataset.car].position));
  }
  for (const el of svg.querySelectorAll('[data-stock]')) el.textContent = state.stock[el.dataset.stock];
}
