import { batchLabel } from '../production-board.js';
import { mountVisionPip, overlayModel, RESULT_TEXT } from '../vision-overlay.js';

// 只在檢視離線驗收時載入 P6 的合成樣本，與批次截圖、實際判定分開。
function mountSamples(root) {
  let sample = 0, measure = 1;
  root.textContent = '載入離線驗收樣本…';
  import('../studio/inspection.js').then(({ inspection }) => {
    const render = () => { root.innerHTML = inspection(sample, measure); };
    render();
    root.addEventListener('click', event => {
      const button = event.target.closest('[data-sample], [data-measure]');
      if (!button) return;
      const key = button.hasAttribute('data-sample') ? 'sample' : 'measure';
      const value = Number(button.dataset[key]);
      if (key === 'sample') sample = value;
      else measure = value;
      render();
      root.querySelector(`[data-${key}="${value}"]`).focus({ preventScroll: true });
    });
  }).catch(() => { root.textContent = '無法載入 P6 離線驗收樣本。'; });
}

export function mountQuality(root, { onInspect }) {
  root.innerHTML = `
    <div class="qc-head">
      <h2>影像來源</h2>
      <div class="qc-source" role="group" aria-label="影像來源">
        <button type="button" data-source="batch">批次辨識</button>
        <button type="button" data-source="p6">P6 離線驗收</button>
      </div>
      <span class="qc-origin"></span>
    </div>
    <div class="qc-offline" hidden></div>
    <div class="qc-batch" hidden>
      <figure class="panel" id="quality-pip" hidden>
        <div class="vision-pip-frame">
          <img id="quality-pip-img" alt="批次最近一次送去辨識的截圖" hidden>
          <svg id="quality-pip-marks" hidden aria-hidden="true"></svg>
          <p class="vision-pip-empty" id="quality-pip-empty"></p>
        </div>
        <figcaption><b id="quality-pip-caption"></b><span id="quality-pip-lines" class="vision-pip-lines"></span></figcaption>
      </figure>
      <div class="panel qc-stations">
        <div class="panel-title"><h2>各站最新辨識</h2><button type="button" data-auto>追蹤最新</button></div>
        <div class="qc-picker" role="group" aria-label="選擇機台"></div>
        <div class="qc-inspect"><span></span><button type="button">查看目前 3D 機內 →</button></div>
      </div>
      <p class="panel qc-empty">尚無可檢視的批次。請先建立批次或選擇歷史批次，也可以切換至 P6 離線驗收。</p>
    </div>`;
  const $ = selector => root.querySelector(selector);
  const offline = $('.qc-offline'), batch = $('.qc-batch'), picker = $('.qc-picker');
  const inspect = $('.qc-inspect button'), auto = $('[data-auto]');
  let source, selected, station, current, lastKey, image;
  const pip = mountVisionPip({ model: () => image, prefix: 'quality-pip' });
  function paint() {
    const { view, historical, recognizing, config } = current;
    const mode = source ?? (view ? 'batch' : 'p6');
    const run = view?.run.id;
    const key = JSON.stringify([mode, run, historical, view?.state.seq, recognizing, selected, Object.keys(config.stations), current.canInspect]);
    if (lastKey === key) return;
    lastKey = key;
    for (const b of root.querySelectorAll('[data-source]')) b.setAttribute('aria-pressed', String(b.dataset.source === mode));
    offline.hidden = mode !== 'p6';
    batch.hidden = !offline.hidden;
    $('.qc-origin').dataset.origin = mode === 'p6' ? 'p6' : historical ? 'history' : 'current';
    if (mode === 'p6') {
      $('.qc-origin').textContent = 'P6 離線報告 · 不是批次資料 · 實拍僅驗微碼，金屬組共 16 張照片、35 碼';
      if (!offline.hasChildNodes()) mountSamples(offline);
      return;
    }
    $('.qc-origin').textContent = view ? `${batchLabel(view, historical)} · 依事件順序顯示` : '尚未選擇批次';
    $('.qc-empty').hidden = Boolean(view);
    $('.qc-stations').hidden = !view;
    if (!view) { image = null; pip.render(); return; }

    // 歷史批次可能有現場已移除的機台。只用批次內的站點，跳轉前另核對目前 3D 配置。
    const ids = new Set(view.run.revisions.flatMap(r => r.operations.map(op => op.station)));
    const latest = new Map();
    let newest;
    for (const op of Object.values(view.state.operations)) {
      for (const e of op.recognitions) {
        if (!newest || e.seq > newest.seq) newest = e;
        if (!latest.has(e.station) || e.seq > latest.get(e.station).seq) latest.set(e.station, e);
      }
    }
    station = selected ?? recognizing?.station ?? newest?.station ?? ids.values().next().value;
    image = overlayModel(view, station, recognizing);
    pip.render();
    auto.setAttribute('aria-pressed', String(!selected));
    if (picker.children.length !== ids.size || [...picker.children].some(b => !ids.has(b.value))) {
      picker.replaceChildren(...Array.from(ids, id => {
        const button = document.createElement('button');
        button.type = 'button';
        button.value = id;
        button.append(id, document.createElement('span'));
        return button;
      }));
    }
    for (const button of picker.children) {
      const event = latest.get(button.value), pending = button.value === recognizing?.station;
      button.setAttribute('aria-pressed', String(station === button.value));
      button.dataset.result = pending ? 'pending' : event?.result ?? '';
      button.lastElementChild.textContent = pending ? '辨識中' : event ? `${event.expected_piece} · ${RESULT_TEXT[event.result]}` : '等待辨識';
    }
    inspect.disabled = !Object.hasOwn(config.stations, station) || current.canInspect === false;
    $('.qc-inspect span').textContent = current.canInspect === false ? '請先完成模組定位'
      : inspect.disabled ? `${station} 未配置於目前 3D` : station;
  }
  $('.qc-source').addEventListener('click', event => {
    const button = event.target.closest('[data-source]');
    if (button) { source = button.dataset.source; paint(); }
  });
  auto.addEventListener('click', () => { selected = null; paint(); });
  picker.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (button) { selected = button.value; paint(); }
  });
  inspect.addEventListener('click', () => onInspect(station));
  return { update(state) {
    if (state.view?.run.id !== current?.view?.run.id) selected = null;
    current = state;
    paint();
  } };
}
