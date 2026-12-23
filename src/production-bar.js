// 生產列（P3-3）：正式批次的代號、狀態、等待原因與按鈕。狀態都在 production-driver.js，這裡只畫與接按鈕。
// 靜態版（沒有 dev server）沒有生產服務：整列停用並寫原因，3D 保留預排回放（D1）。
const STATUS_TEXT = { ready: '就緒', running: '生產中', stopped: '停線', completed: '完成', terminated: '已終止' };
export const STOP_TEXT = { mismatch: '確認錯件', unconfirmed: '重讀仍無法確認', mes_failed: 'MES 重試耗盡',
  mes_rejected: 'MES 拒收', page_reload: '頁面重新載入',
  capture_lost: '取像程序失聯', service_restart: '生產服務重新啟動' };
const REASON_TEXT = { cause_unresolved: '停線原因還沒排除', mes_pending: '還有 MES 交易沒確認' };

// production：驅動端，null 是靜態版。canCreate()：正式布局能不能建批次（回原因字串或 null）。
// create()：用正式布局建一批（「再生產一批」）。reviewing()：3D 現在是不是在播這一批（草稿有改動或在編輯時播草稿）。
// onPick(id)：歷史選單選了一批（'' 是清掉），看板與甘特圖切過去。
// history()：歷史批次清單（run-history.js），新的在前。
// control：控制權（control.js），null 是靜態版；onTake()：按了「接手控制」。唯讀時會改批次的按鈕都停用（P7-3）
// scenarios()：情境 [{ name, label, missing }]（missing 是找不到注入目標的原因）；scenario()：下一批要用的情境；
// onScenario(name)：按了情境按鈕（P3-5 選單，P4-4 改成一鍵按鈕，主企劃 7.7）。停線的恢復與終止在停線面板（stop-panel.js）
export function mountProductionBar({ production, canCreate, create, reviewing, history = () => [], onPick = () => {},
  scenarios = () => [], scenario = () => 'baseline', onScenario = () => {}, control = null, onTake = () => {} }) {
  const $ = id => document.getElementById(id);
  const root = $('production-bar'), idEl = $('production-id'), statusEl = $('production-status'), text = $('production-text');
  const startBtn = $('production-start'), newBtn = $('production-new'), historySelect = $('production-history');
  const scenarioRow = $('production-scenario'), controlEl = $('production-control'), takeBtn = $('control-take');
  takeBtn.addEventListener('click', () => onTake());
  scenarioRow.hidden = !scenarios().length; // 私有服務不收測試注入，整列不顯示
  let historyKey = '', scenarioKey = '';

  startBtn.addEventListener('click', () => production?.start());
  newBtn.addEventListener('click', () => create());
  historySelect.addEventListener('change', () => { render(); onPick(historySelect.value); });
  scenarioRow.addEventListener('click', e => {
    const button = e.target.closest('button[data-scenario]');
    if (button && !button.disabled) onScenario(button.dataset.scenario);
  });

  // 生產中與停線時按下的是這一批的情境（不能換）；其他時候是下一批要用的情境，就緒時按別的情境會重建這一批。
  // 找不到注入目標的停用，滑鼠移上去看原因
  function renderScenario(batch) {
    const list = scenarios(), live = ['running', 'stopped'].includes(batch?.state.status);
    const pressed = live ? batch.run.scenario.name : scenario(), locked = !production || live || production.busy || Boolean(production.readOnly);
    const key = JSON.stringify([list, pressed, locked, live && batch.run.id]);
    if (key === scenarioKey) return;
    scenarioKey = key;
    scenarioRow.replaceChildren(...list.map(s => {
      const button = Object.assign(document.createElement('button'), { type: 'button', textContent: s.label,
        disabled: locked || Boolean(s.missing),
        title: s.missing ?? (live ? `批次 ${batch.run.id} 生產中，完成或終止後才能換情境` : '下一批用這個情境；就緒時按下會重建這一批') });
      button.dataset.scenario = s.name;
      button.setAttribute('aria-pressed', String(s.name === pressed));
      return button;
    }));
  }

  function line(batch) {
    // 分母是生效版本要過的關卡；隔離件（P3-6）只算它已經過的
    const { state, run } = batch, isolated = new Set(state.isolated);
    const ops = run.revisions.find(r => r.revision === state.revision).operations;
    const total = kind => ops.filter(op => !isolated.has(op.piece) || state.operations[op.id][kind]).length;
    const counts = `進站 ${state.counts.trackIn}/${total('trackIn')} · 出站 ${state.counts.trackOut}/${total('trackOut')} · 完工 ${state.done.length} 件`
      + (isolated.size ? ` · 隔離 ${isolated.size} 件` : '');
    if (state.status === 'ready') {
      if (!state.published) return '等 MES 確認第 1 版派工…';
      const cameras = production.cameras?.runId === run.id ? production.cameras : null;
      if (cameras?.ready === false) return `第 ${state.revision} 版派工已由 MES 確認 · 辨識相機沒有就緒：${cameras.error}`;
      if (!cameras?.ready) return `第 ${state.revision} 版派工已由 MES 確認 · 辨識相機試拍中…`;
      return `第 ${state.revision} 版派工已由 MES 確認、辨識相機就緒，按「開始生產」時鐘歸零`;
    }
    if (state.status === 'stopped') {
      const lock = state.interlock, where = lock.operation_id ? ` · ${lock.operation_id}` : '';
      const pending = state.pending.length ? ` · 待確認 MES 交易 ${state.pending.length} 筆` : '';
      return `停線：${STOP_TEXT[lock.reason] ?? lock.reason}${where}${pending} · 在下方停線面板處置`;
    }
    if (state.status === 'running') return `${production.wait?.text ?? '依時刻表前進'} · ${counts}`;
    return `${counts} · ${reviewing() ? '回看中，可以拖時間軸' : '3D 顯示草稿；捨棄草稿或關掉編輯後回看這一批'}`;
  }

  function renderHistory(list, currentId) {
    const key = JSON.stringify(list.map(h => [h.id, h.status, h.done]));
    if (key === historyKey) return;
    historyKey = key;
    const picked = historySelect.value;
    historySelect.replaceChildren(new Option(`歷史批次（${list.length}）`, ''), ...list.map(h =>
      new Option(`${h.id} · ${h.orderId} · ${STATUS_TEXT[h.status] ?? h.status} · 完工 ${h.done}${h.id === currentId ? ' · 目前' : ''}`, h.id)));
    if (list.some(h => h.id === picked)) historySelect.value = picked;
  }

  function renderControl() {
    controlEl.hidden = !control;
    takeBtn.hidden = !control || control.held;
    if (!control) return;
    const { held, current } = control, at = current && new Date(current.acquired_at).toLocaleTimeString('zh-TW', { hour12: false });
    controlEl.dataset.held = String(held);
    controlEl.textContent = held ? `控制中 #${current.epoch}`
      : current ? `唯讀 · ${current.who ?? '另一個分頁'} 於 ${at} 取得控制權 #${current.epoch}` : '唯讀 · 目前沒有人控制';
  }

  function render() {
    renderControl();
    if (!production) {
      root.dataset.status = 'static';
      idEl.textContent = '—';
      statusEl.textContent = '停用';
      text.textContent = '靜態版沒有生產服務：只能預排回放。正式生產要在本機用 npm run dev 開啟。';
      for (const b of [startBtn, newBtn, historySelect]) b.disabled = true;
      renderScenario(null);
      return;
    }
    const batch = production.batch, status = batch?.state.status ?? 'none';
    root.dataset.status = status;
    idEl.textContent = batch ? `${batch.run.id} · ${batch.run.orderId}` : '—';
    statusEl.textContent = batch ? STATUS_TEXT[status] : '沒有批次';
    const blocked = canCreate();
    let message = batch ? line(batch) : blocked ?? '正式布局還沒有批次，按「建立批次」';
    const picked = history().find(h => h.id === historySelect.value && h.id !== batch?.run.id);
    if (picked) message = `${picked.id}（${picked.orderId}）${STATUS_TEXT[picked.status]} · 完工 ${picked.done} 件 · 第 ${picked.revision} 版 · 看板與甘特圖顯示這一批，3D 仍是目前批次`;
    // 驅動端的錯誤結尾是原因代碼；認得的換成中文
    const raw = production.error, code = raw?.split('：').at(-1);
    const error = raw && (REASON_TEXT[code] ? raw.replace(code, REASON_TEXT[code]) : raw);
    text.textContent = error ? `${message} · ${error}` : message;
    text.dataset.tone = error ? 'error' : '';
    startBtn.hidden = status !== 'ready';
    startBtn.disabled = !production.producible() || production.busy;
    newBtn.hidden = !['none', 'completed', 'terminated'].includes(status);
    newBtn.textContent = status === 'none' ? '建立批次' : '再生產一批';
    newBtn.disabled = Boolean(blocked) || production.busy;
    newBtn.title = blocked ?? '';
    renderScenario(batch);
    historySelect.disabled = !history().length;
    renderHistory(history(), batch?.run.id);
  }

  render();
  return { render };
}
