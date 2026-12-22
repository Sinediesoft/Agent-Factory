import { PlaybackClock } from '../playback.js';
import { machineStatusText } from '../machine-status.js';
import { updateFloorMap } from './floor-map.js';
import { paintTwin } from './twin.js';
import { scenarios, snapshot, time } from './model.js';
import { inspection } from './inspection.js';
import { choices, icon, title, transport, blueprint, overview, planner, wall, machineArt } from './views.js';

const $ = selector => document.querySelector(selector);
const main = $('#studio');
const favoriteKey = 'agentFactory.studio.favorite';
const valid = id => Object.hasOwn(choices, id);
let favorite;
try { favorite = localStorage.getItem(favoriteKey); } catch { /* Private window */ }
const fromHash = () => location.hash.slice(1).toUpperCase();
let view = valid(fromHash()) ? fromHash() : valid(favorite) ? favorite : 'A';
let all = scenarios('SO-001'), scenario = all[0], option = 0, selected = 'CNC-R02';
let sample = 0, measure = 1;
const clock = new PlaybackClock(scenario.run.durationTicks);
clock.seek(.8 * clock.durationTicks);

$('nav').innerHTML = Object.entries(choices).map(([key, [name]]) =>
  `<a href="#${key}" data-view="${key}"><b>${key}</b>${name}</a>`).join('');
function star() {
  const active = view === favorite;
  $('#star').setAttribute('aria-pressed', String(active));
  $('#star').innerHTML = icon('star') + (active ? '已設首選' : '設為首選');
}
$('#star').onclick = () => {
  favorite = favorite === view ? null : view;
  let note = favorite ? `首選 ${favorite} · ${choices[favorite][0]}` : '已取消首選';
  try {
    if (favorite) localStorage.setItem(favoriteKey, favorite);
    else localStorage.removeItem(favoriteKey);
  } catch { note += '（僅本次有效）'; }
  $('#saved').textContent = note;
  star();
};

const status = machine => machine.status === 'ready' ? '待收料' : machineStatusText(machine.status);
function bind(key, value) {
  const el = main.querySelector(`[data-bind="${key}"]`);
  if (el && el.textContent !== String(value)) el.textContent = value;
}

function updateSelection(state) {
  const { operations, config, row } = scenario;
  const station = config.stations[selected], machine = state.machines[selected];
  const jobs = operations.filter(op => op.station === selected);
  const current = jobs.find(op => op.start <= state.tick && op.end > state.tick);
  const op = current || jobs.find(op => op.start > state.tick);
  bind('machine', selected);
  bind('work', [machine.piece, status(machine)].filter(Boolean).join(' · '));
  bind('op', op ? `${current ? '當前' : '下一道'}　${op.piece}　${time(op.start)} – ${time(op.end)}` :
    jobs.length ? '本單已無後續加工' : '本單未安排此機台');
  if (view === 'C') {
    if ($('#pick').value !== selected) $('#pick').value = selected;
    const src = machineArt(scenario, selected);
    if ($('#module').getAttribute('src') !== src) $('#module').src = src;
    bind('label', station.label);
    bind('position', `${station.x} / ${station.z} m`);
    bind('dock', station.socket);
    bind('count', jobs.length + ' 道');
    bind('usage', (row.machineUtilization[selected] * 100).toFixed(1) + '%');
    updateFloorMap($('.board svg'), state, selected);
  }
  if (view === 'A') paintTwin($('.twin'), state);
  for (const el of main.querySelectorAll('[data-machine]:not(.board *)')) {
    const id = el.dataset.machine, m = state.machines[id];
    const pressed = String(id === selected);
    if (el.getAttribute('aria-pressed') !== pressed) el.setAttribute('aria-pressed', pressed);
    if (el.dataset.status !== m.status || el.dataset.piece !== (m.piece ?? '')) {
      el.dataset.status = m.status;
      el.dataset.piece = m.piece ?? '';
      if (el.classList.contains('station')) {
        el.querySelector('.status').textContent = status(m);
        el.querySelector('.piece').textContent = m.piece || '—';
      }
    }
  }
}

function paint() {
  if (view === 'D') return;
  const tick = clock.tick, play = $('#play');
  const action = clock.playing ? '暫停' : tick === clock.durationTicks ? '重新播放' : '播放模擬';
  if (play.textContent !== action) play.innerHTML = icon(clock.playing ? 'pause' : 'play') + action;
  bind('time', time(tick));
  $('#tick').value = tick;
  $('#tick').setAttribute('aria-valuetext', time(tick));
  if (view === 'B') {
    const active = scenario.operations.filter(op => op.start <= tick && op.end > tick);
    main.style.setProperty('--tick', tick);
    bind('task', active.length ? active.map(op => `${op.piece} · ${op.station}`).join('　/　') :
      tick === clock.durationTicks ? '回放結束' : '此刻無加工工序');
    return;
  }
  const state = snapshot(scenario, tick);
  bind('busy', state.busy);
  bind('ready', state.ready);
  bind('done', state.stock.FG);
  bind('steps', state.steps);
  main.style.setProperty('--steps', state.steps / scenario.operations.length * 100 + '%');
  updateSelection(state);
}

function render() {
  clock.pause();
  const fraction = clock.tick / clock.durationTicks;
  scenario = all[view === 'B' ? option : 0];
  clock.durationTicks = scenario.run.durationTicks;
  clock.seek(fraction * clock.durationTicks);
  document.body.dataset.view = view;
  $('nav').querySelectorAll('a').forEach(a => {
    if (a.dataset.view === view) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  star();
  $('#origin').textContent = view === 'D'
    ? 'P6 離線驗收 · 實拍只驗微碼，金屬組為 16 張照片共 35 碼。'
    : '合成模擬　/　未連線 Hermes、MES 或實體設備　/　回放包含手臂歸位';
  const screens = { A: overview, B: planner, C: blueprint, D: () => inspection(sample, measure), E: wall };
  main.innerHTML = title(view, scenario) + screens[view](scenario, all) + (view === 'D' ? '' : transport(scenario, clock));
  if (view === 'D') return;
  $('#order').onchange = e => {
    try {
      all = scenarios(e.target.value);
      option = 0;
      selected = all[0].operations[0].station;
      render();
      $('#order').focus();
    } catch (error) {
      $('#saved').textContent = error.message;
      $('#order').value = scenario.order.id;
    }
  };
  if ($('#pick')) $('#pick').onchange = e => { selected = e.target.value; paint(); };
  $('#speed').onchange = e => { clock.rate = Number(e.target.value); };
  $('#tick').oninput = e => { clock.seek(Number(e.target.value)); paint(); };
  $('#start').onclick = () => { clock.pause(); clock.seek(0); paint(); };
  $('#play').onclick = () => {
    if (clock.playing) clock.pause();
    else {
      if (clock.tick === clock.durationTicks) clock.seek(0);
      clock.play();
    }
    paint();
  };
  paint();
}

window.addEventListener('hashchange', () => {
  view = valid(fromHash()) ? fromHash() : valid(favorite) ? favorite : 'A';
  render();
  window.scrollTo(0, 0);
});
main.addEventListener('keydown', e => {
  const machine = e.target.closest('g[data-machine]');
  if (machine && ['Enter', ' '].includes(e.key)) {
    e.preventDefault();
    selected = machine.dataset.machine;
    paint();
  }
});
main.addEventListener('click', e => {
  const el = e.target.closest('[data-machine], button');
  if (!el) return;
  const d = el.dataset;
  if (d.view) location.hash = d.view;
  if (d.machine) { selected = d.machine; paint(); }
  if (d.jump) { clock.pause(); clock.seek(Number(d.jump)); paint(); }
  for (const key of ['option', 'sample', 'measure']) {
    if (!(key in d)) continue;
    if (key === 'option') option = Number(d.option);
    if (key === 'sample') sample = Number(d.sample);
    if (key === 'measure') measure = Number(d.measure);
    render();
    main.querySelector(`[data-${key}="${d[key]}"]`).focus({ preventScroll: true });
  }
});
render();
setInterval(() => {
  if (clock.playing) {
    clock.advance(performance.now());
    paint();
  }
}, 100);
