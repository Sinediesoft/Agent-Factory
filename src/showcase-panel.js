// 三單連續展示的畫面（P2-8）：3D 畫面上方的進度列（第幾單、下一單、換線計時）與工單配方區的換線紀錄。
// 流程與計時在 changeover.js；這裡只把狀態畫出來。
import { ORDERS } from './config.js';
import { SHOWCASE_ORDERS } from './changeover.js';

const $ = id => document.getElementById(id);
const el = (tag, text, cls) => Object.assign(document.createElement(tag), text !== undefined ? { textContent: text } : {}, cls ? { className: cls } : {});
const clock = ms => {
  if (ms == null) return '—';
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};
const seconds = ms => ms == null ? '—' : `${(ms / 1000).toFixed(1)} 秒`;
const LIMIT_MS = 10 * 60 * 1000 + 5000; // 換線總耗時門檻 10 分 5 秒（主企劃 11.5.1，12-19 放寬）
const orderName = id => `${id} ${ORDERS[id].recipe.title}`;
const PHASE = {
  planning: '規劃中', confirm: '方案可確認', producing: '生產中', paused: '已暫停', finished: '三單完成', stopped: '已結束',
};

// showcase：changeover.js 的控制器。planner()：目前的規劃者名稱。hermesTimes(request)：該請求的 planTimes，沒有時回 null。
// batch()：這一單綁定的批次 { id, status }（停線時寫要先處置，P3-5）
export function mountShowcasePanel({ showcase, planner, hermesTimes, batch = () => null }) {
  const bar = $('showcase-bar'), steps = $('showcase-steps'), list = $('changeover-list');
  let listSignature = '';

  const stoppedBatch = state => { const b = batch(); return Boolean(b) && b.id === state.runId && b.status === 'stopped'; };
  function renderBar(state) {
    bar.hidden = !state || state.phase === 'stopped';
    if (bar.hidden) return;
    bar.dataset.phase = state.phase;
    steps.replaceChildren(...SHOWCASE_ORDERS.map((id, i) => {
      const li = el('li', `${'①②③'[i]} ${orderName(id)}`);
      li.dataset.state = i < state.index || state.phase === 'finished' ? 'done' : i === state.index ? 'current' : 'next';
      return li;
    }));
    const id = SHOWCASE_ORDERS[state.index], next = SHOWCASE_ORDERS[state.index + 1];
    $('showcase-phase').textContent = PHASE[state.phase];
    $('showcase-detail').textContent = {
      planning: `${planner()}正在規劃第 ${state.index + 1} 單 ${orderName(id)}${state.settled ? '，播完改動就能確認' : ''}`,
      confirm: `推薦方案已經在草稿裡，檢查後按 3D 畫面上的「確認套用」`,
      producing: stoppedBatch(state) ? `批次 ${state.runId} 停線：在停線面板處置並按「恢復生產」，完成後才帶${next ? `下一單 ${orderName(next)}` : '結束'}`
        : next ? `批次完成後自動帶下一單 ${orderName(next)}` : '最後一單，批次完成就結束',
      paused: state.reason,
      finished: '兩次換線的成績與三批履歷在下方「換線紀錄」',
    }[state.phase] ?? '';
    const times = showcase.times(state.index);
    const final = state.phase === 'finished' ? showcase.times(SHOWCASE_ORDERS.length - 1) : times;
    $('showcase-timer-label').textContent = state.phase === 'finished' ? '最後一次換線' : state.index ? '換線計時' : '初次建線';
    $('showcase-timer').textContent = clock(final?.total);
    $('showcase-timer-note').textContent = final?.waiting != null ? `等你確認 ${clock(final.waiting)}（不計）` : '';
    $('showcase-retry').hidden = state.phase !== 'paused';
    $('showcase-stop').textContent = state.phase === 'finished' ? '關閉' : '結束展示';
  }

  function recordCard(state, record) {
    const times = showcase.times(record.index), hermes = record.request ? hermesTimes(record.request) : null;
    const card = el('article', undefined, 'changeover-card');
    const title = record.initial ? `① 初次建線 ${orderName(record.to)}` : `${'①②③'[record.index]} ${record.from} → ${orderName(record.to)}`;
    card.append(el('h4', title));
    const rows = [
      ['自動規劃', clock(times.planning) + (record.initial ? '（初次建線另計）' : '')],
      ['等你確認', `${clock(times.waiting)}（不計入）`],
      ['套用至可生產', seconds(times.applying)],
      ['換線總耗時', `${clock(times.total)}${record.initial ? '' : times.total <= LIMIT_MS ? '（門檻 10:05 內）' : '（超過門檻 10:05）'}`],
    ];
    if (record.request?.startsWith('script-')) rows.push(['規劃者', '工具腳本（代替 Hermes，開發用）']);
    if (hermes) {
      const tools = hermes.tools.filter(t => t.round != null);
      rows.push(['Hermes', `排隊 ${seconds(hermes.queued)} · 答完 ${seconds(hermes.done)} · 工具 ${tools.length} 次，往返共 ${seconds(tools.reduce((a, t) => a + t.round, 0))}`]);
    }
    if (!record.initial) {
      rows.push(['設備沿用率', `${record.retention.kept}/${record.retention.of} 台＝${Math.round(record.retention.kept / record.retention.of * 100)}%`
        + `，共用站（粗加工、研磨、品檢）沿用 ${record.shared.length}/3 類`]);
      rows.push(['退回庫存', record.returned.map(r => `${r.label} ${r.count}`).join('、') || '無']);
      rows.push(['從庫存調出', record.deployed.map(r => `${r.label} ${r.count}`).join('、') || '無']);
      rows.push(['庫存差額', record.stockDelta.map(r => `${r.label} ${r.change > 0 ? '+' : ''}${r.change}`).join('、') || '0（沒有增購）']);
      rows.push(['模擬換線時長', `${record.motionSeconds} 秒（3D 拆裝動畫，1 倍速）`]);
      rows.push(['設備 ID', [`沿用 ${record.kept.join('、') || '無'}`, record.ids.removed.length && `退回 ${record.ids.removed.join('、')}`,
        record.ids.added.length && `新增 ${record.ids.added.join('、')}`, record.ids.moved.length && `移動 ${record.ids.moved.join('、')}`]
        .filter(Boolean).join('；')]);
    }
    if (record.batch) {
      const done = state.index > record.index || state.phase === 'finished';
      rows.push(['批次', `${record.batch.pieces} 件 × 工序共 ${record.batch.operations} 次，模擬完工 ${record.batch.completedMinutes} 分鐘`
        + `${record.batch.lateMinutes ? `（晚交 ${record.batch.lateMinutes}）` : '（準時）'}${record.runId ? ` · ${record.runId}` : ''}${done ? ' · 完成' : ' · 生產中'}`]);
    }
    const dl = el('dl');
    for (const [k, v] of rows) dl.append(el('dt', k), el('dd', v));
    card.append(dl);
    return card;
  }

  function renderList(state) {
    const records = (state?.records ?? []).filter(Boolean);
    $('changeover-panel').hidden = !records.length;
    // 規劃中的計時每秒都在變，紀錄只在換線結束後才固定：簽名包含目前這單的狀態
    const signature = JSON.stringify([state?.id, state?.phase, state?.index, records.length, Math.floor(performance.now() / 1000)]);
    if (signature === listSignature) return;
    listSignature = signature;
    list.replaceChildren(...records.map(r => recordCard(state, r)));
    const finished = state?.phase === 'finished' ? records.filter(r => !r.initial).map(r => clock(showcase.times(r.index).total)) : [];
    $('changeover-summary').textContent = finished.length ? `兩次換線 ${finished.join('、')}` : `${records.length} 筆`;
  }

  return {
    render() {
      const state = showcase.state;
      renderBar(state);
      renderList(state);
    },
  };
}
