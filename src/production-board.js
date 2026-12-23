// 正式批次的看板（P3-4，主企劃 7.1、9.4、11.5.2）：工件履歷、辨識統計、MES 連線、更新延遲。
// 上半是純函式，吃批次帳 GET /runs/{id} 的結果（view = { run, state, transactions, events }），甘特圖（gantt.js）也用；
// 下半 mountProductionBoard 只畫 DOM。看板只讀批次帳：事件是實績，時刻表是預排。
import { trackingId } from './domain/event-ids.js';
import { ticksToSeconds } from './config.js';
import { STOP_TEXT } from './production-bar.js';
import { isolatedIn } from './production-run.js';
import { captureUrl, markedPicture, readingMarks } from './vision-overlay.js';
import { exceptionRows, replicaLine } from './production-analysis.js';

// 生效中的排程版本
export const revisionOf = view => view.run.revisions.find(r => r.revision === view.state.revision);

// 一道工序在批次帳上的進度，甘特圖與工件履歷共用：
//   actual：'none' 還沒進站、'running' 進站還沒出站、'done' 出站確認、'stopped' 進站後工件隔離（不會出站）
//   recognition：最後一次辨識 'match' 一致、'mismatch' 錯件、'warn' 讀不到或低信心、'pending' 到了關卡還沒有結果、null 還沒到
//   mesIn、mesOut：'confirmed' MES 確認、'pending' 送出或該送了但還沒確認、null 還沒到
// 隔離件（P3-6）的工序不再等任何結果：沒有 pending
export function operationProgress(view, op) {
  const { run, state, transactions = [] } = view, progress = state.operations[op.id];
  const sent = kind => {
    const id = trackingId(run.id, op.id, kind);
    return transactions.some(t => t.event_id === id && t.state !== 'confirmed');
  };
  const last = progress.recognitions.at(-1)?.result, closed = isolatedIn(run, state).has(op.piece);
  const reached = !closed && state.tick >= op.start && state.status !== 'ready';
  return {
    actual: progress.trackOut ? 'done' : progress.trackIn ? (closed ? 'stopped' : 'running') : 'none',
    recognition: last === 'match' || last === 'mismatch' ? last : last ? 'warn'
      : reached && !progress.trackIn ? 'pending' : null,
    mesIn: progress.trackIn ? 'confirmed' : !closed && (sent('track_in') || last === 'match') ? 'pending' : null,
    mesOut: progress.trackOut ? 'confirmed' : !closed && (sent('track_out') || (progress.trackIn && state.tick >= op.end)) ? 'pending' : null,
  };
}

// 各版出現過的工序（同一個 ID 取最新那一版的）；cancelled：生效版本裡沒有，是隔離件取消的
export function operationsSeen(view) {
  const effective = new Set(revisionOf(view).operations.map(op => op.id)), out = new Map();
  for (const r of view.run.revisions.filter(r => r.revision <= view.state.revision))
    for (const op of r.operations) out.set(op.id, op);
  return [...out.values()].map(op => ({ op, cancelled: !effective.has(op.id) }));
}

// 每件工件的去向：完工、隔離、未完成分開列
export function pieceStatus(view) {
  const pieces = [...new Set(view.run.revisions[0].operations.map(op => op.piece))].sort();
  const done = new Set(view.state.done), isolated = new Set(view.state.isolated);
  return pieces.map(id => ({ id, status: done.has(id) ? 'done' : isolated.has(id) ? 'isolated' : 'open' }));
}

// 訂單卡的數字：完工、隔離、未完成，交期與預估完工。estimate 是生效版本時刻表最後一件入庫的分鐘數
// （sim.stats.completedAtMinutes，跟畫面其他地方的「完工」同一個數；時刻表結束還包含手臂歸位）
export function orderSummary(view, order, estimate) {
  const pieces = pieceStatus(view), count = s => pieces.filter(p => p.status === s).length;
  return { done: count('done'), isolated: count('isolated'), open: count('open'), total: pieces.length,
    dueMinutes: order.dueMinutes, estimateMinutes: estimate, late: estimate > order.dueMinutes };
}

// 辨識統計：每種結果幾次、重讀幾次（同一道第 2 次起）、讀了幾道
export function recognitionStats(view) {
  const all = Object.values(view.state.operations).flatMap(op => op.recognitions);
  const count = r => all.filter(e => e.result === r).length;
  return { reads: all.length, match: count('match'), mismatch: count('mismatch'), unreadable: count('unreadable'),
    low_confidence: count('low_confidence'), retries: all.filter(e => e.attempt > 1).length,
    operations: Object.values(view.state.operations).filter(op => op.recognitions.length).length };
}

// 每台機台最新的辨識結果（機台狀態格用）
export function latestRecognition(view) {
  const out = {};
  for (const e of Object.values(view.state.operations).flatMap(op => op.recognitions).sort((a, b) => a.seq - b.seq))
    out[e.station] = { piece: e.expected_piece, result: e.result, operation_id: e.operation_id };
  return out;
}

// 一件工件的履歷：走過的站（依預排先後）、每次讀值與信心（人工重新辨識帶操作人）、換件與人工放行、MES 狀態。
// 讀值帶截圖（P4-4）：captures 是送去辨識的那張（帶框）與原圖的網址，原圖只在有套劣化時另列；沒有截圖是 null
// 隔離件也列出被取消的工序（cancelled），停線那一站的讀值留在上面
export function pieceHistory(view, piece) {
  return operationsSeen(view).filter(({ op }) => op.piece === piece).sort((a, b) => a.op.start - b.op.start).map(({ op, cancelled }) => ({
    id: op.id, step: op.step, station: op.station, start: op.start, end: op.end, cancelled, ...operationProgress(view, op),
    readings: view.state.operations[op.id].recognitions.map(e => ({ attempt: e.attempt, result: e.result, reason: e.reason ?? null,
      datamatrix: e.reading.datamatrix, ocr: e.reading.ocr, operator: e.operator ?? null, captures: capturesOf(view.run, e) })),
    interventions: view.events.filter(e => e.type === 'intervention.recorded' && e.operation_id === op.id && e.action !== 'retry_mes')
      .map(e => ({ action: e.action, operator: e.operator, note: e.note ?? null })),
  }));
}

function capturesOf(run, event) {
  const c = event.reading.capture;
  if (!c) return null;
  return { id: c.id, sent: captureUrl(run.id, c.id), raw: c.degrade ? captureUrl(run.id, c.id, { raw: true }) : null,
    width: c.width, height: c.height, marks: readingMarks(run, event) };
}

// 看的是哪一批、哪一版派工。historical：從歷史選單切過來的，3D 播的是別批
export const batchLabel = ({ run, state }, historical) => `${historical ? '歷史批次' : '目前批次'} ${run.id} · ${run.orderId}`
  + ` · 第 ${state.revision} 版派工${state.published >= state.revision ? '（MES 已確認）' : '（等 MES 確認）'}`;

// 事件追溯用：批次帳裡的辨識、MES 與停線事件（新的在前）
const EVENT_TEXT = { 'production.started': '開始生產', 'production.resumed': '恢復生產', 'production.completed': '批次完成',
  'production.terminated': '批次終止', 'schedule.published': '派工確認', 'schedule.revised': '改排發布',
  'mes.track_in': 'MES 進站', 'mes.track_out': 'MES 出站' };
const INTERVENTION_TEXT = { replace: '換件', release: '人工放行', retry_mes: '重試 MES' };
const RESULT_TEXT = { match: '一致', mismatch: '錯件', unreadable: '讀不到', low_confidence: '低信心' };
export function batchTrace(view, limit = 12) {
  return view.events.slice(-limit).reverse().map(e => ({ tick: e.sim_tick, seq: e.seq,
    text: e.type === 'recognition.completed' ? `辨識${RESULT_TEXT[e.result] ?? e.result} · ${e.operation_id} ${e.station} 第 ${e.attempt} 次`
      : e.type === 'interlock.raised' ? `停線 · ${STOP_TEXT[e.reason] ?? e.reason}${e.operation_id ? ` ${e.operation_id}` : ''}`
      : e.type === 'intervention.recorded' ? `處置 · ${INTERVENTION_TEXT[e.action] ?? e.action}${e.operation_id ? ` ${e.operation_id}` : ''} · ${e.operator}${e.note ? `：${e.note}` : ''}`
      : `${EVENT_TEXT[e.type] ?? e.type}${e.operation_id ? ` · ${e.operation_id} ${e.station ?? ''}` : ''}${e.operator ? ` · ${e.operator}` : ''}${e.note ? `：${e.note}` : ''}` }));
}

// 更新延遲（主企劃 11.5.2）：每次收到批次帳的新狀態（辨識、MES 回應、本機狀態變更）記收到時間，
// 受影響的畫面畫完後的下一個 requestAnimationFrame 記完成時間。只記真的有變的那幾次
export function latencySummary(samples) {
  if (!samples.length) return { count: 0, p95: null, max: null };
  const sorted = [...samples].sort((a, b) => a - b);
  return { count: sorted.length, p95: sorted[Math.ceil(sorted.length * 0.95) - 1], max: sorted.at(-1) };
}
// 批次帳的內容變了沒：事件序號與每筆交易的狀態、次數
export const viewSignature = view => view ? `${view.run.id}:${view.state.seq}:${view.state.status}:`
  + view.transactions.map(t => `${t.state}${t.attempts}`).join(',') : '';

// ---- DOM ----
const fmt = tick => {
  const s = Math.floor(ticksToSeconds(tick));
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map(n => String(n).padStart(2, '0')).join(':');
};
const MES_TEXT = { confirmed: '已確認', pending: '待確認' };
const STATUS_TEXT = { done: '完工', isolated: '隔離', open: '未完成' };
const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
};
const pct = v => `${Math.round(v * 100)}%`;

// getView() 回目前看板看的批次（null 是沒有批次）；mesStatus() 回 /production/status 的結果（null 是連不上）；
// hermesStatus() 回同一個回覆裡這一批的履歷同步狀態（P5-3，null 是還沒讀到）；
// analysis：production-analysis.js 的控制器，異常列的「分析」按鈕用它（null 是靜態版，不顯示按鈕）；
// historical()：看的是不是歷史選單選的批次；offline：沒有生產服務時寫的原因（靜態版）
export function mountProductionBoard({ getView, historical = () => false, mesStatus, hermesStatus = () => null, analysis = null, offline = null }) {
  const $ = id => document.getElementById(id);
  const chips = $('piece-chips'), history = $('piece-history'), stats = $('recognition-stats'), mes = $('mes-link');
  const exceptions = $('batch-exceptions'), replica = $('replica-link');
  exceptions.addEventListener('click', e => {
    const button = e.target.closest('button[data-seq]'), view = getView();
    if (button && view) analysis?.ask(view, Number(button.dataset.seq));
  });
  let picked = null, key = '';
  const opened = new Set(); // 展開看截圖的讀值（截圖 ID），重畫時保持展開
  chips.addEventListener('click', e => {
    const chip = e.target.closest('[data-piece]');
    if (chip) pick(chip.dataset.piece);
  });
  function pick(piece) { picked = piece; key = ''; render(); }

  function renderChips(view) {
    chips.replaceChildren(...pieceStatus(view).map(p => {
      const chip = el('button', `piece-chip ${p.status}`, p.id);
      chip.type = 'button'; chip.dataset.piece = p.id; chip.title = `${p.id} · ${STATUS_TEXT[p.status]}`;
      chip.setAttribute('aria-pressed', String(p.id === picked));
      return chip;
    }));
  }
  function renderHistory(view) {
    if (!picked) return history.replaceChildren(el('p', 'board-empty', '點甘特圖的加工色條或上面的工件，看它走過的站、讀值與 MES 狀態。'));
    const rows = pieceHistory(view, picked).map(h => {
      const row = el('div', `piece-step rec-${h.recognition ?? 'none'}`);
      const head = el('div', 'piece-step-head');
      head.append(el('strong', null, `${h.station} · ${h.step}${h.cancelled ? ' · 已取消（隔離）' : h.actual === 'stopped' ? ' · 加工後隔離' : ''}`),
        el('time', null, `${fmt(h.start)}–${fmt(h.end)}`));
      const mesLine = el('div', 'piece-step-mes',
        `進站 ${MES_TEXT[h.mesIn] ?? '—'} · 出站 ${MES_TEXT[h.mesOut] ?? '—'} · ${h.id}`);
      const reads = h.readings.length ? h.readings.map(r => readRow(r, `第 ${r.attempt} 次 ${RESULT_TEXT[r.result]}${r.reason ? `（${r.reason}）` : ''} · 微碼 ${r.datamatrix.text ?? '讀不到'} ${pct(r.datamatrix.confidence)} · 字元 ${r.ocr.text ?? '讀不到'} ${pct(r.ocr.confidence)}${r.operator ? ` · 人工 ${r.operator}` : ''}`))
        : [el('div', 'piece-read muted', h.cancelled ? '工件隔離，這一站取消' : h.recognition === 'pending' ? '等辨識結果' : '還沒到這一站')];
      const acts = h.interventions.map(a => el('div', 'piece-read intervention',
        `${INTERVENTION_TEXT[a.action]} · ${a.operator}${a.note ? `：${a.note}` : ''}`));
      row.append(head, ...reads, ...acts, mesLine);
      return row;
    });
    const batch = el('p', 'piece-batch', batchLabel(view, historical()));
    batch.dataset.origin = historical() ? 'history' : 'current';
    history.replaceChildren(el('h4', null, `${picked} 履歷`), batch, ...rows);
  }
  // 有截圖的讀值可以展開看（送去辨識的那張；有套劣化時另列原圖）。圖片展開時才載入
  function readRow(r, text) {
    if (!r.captures) return el('div', 'piece-read', text);
    const box = el('details', 'piece-read'), summary = el('summary', null, text);
    box.append(summary);
    const fill = () => {
      if (box.querySelector('img')) return;
      const { id, sent, raw, width, height, marks } = r.captures;
      box.append(...[['送去辨識', sent, marks], ...(raw ? [['原圖（劣化前）', raw, []]] : [])].map(([label, src, marks]) => {
        const fig = el('figure', 'piece-capture');
        fig.append(markedPicture({ src, alt: `${id} ${label}`, width, height, marks }), el('figcaption', null, label));
        return fig;
      }));
    };
    box.addEventListener('toggle', () => {
      if (box.open) { opened.add(r.captures.id); fill(); } else opened.delete(r.captures.id);
    });
    if (opened.has(r.captures.id)) { box.open = true; fill(); }
    return box;
  }
  function renderStats(view) {
    const s = recognitionStats(view);
    const cells = [['讀取', s.reads], ['一致', s.match], ['錯件', s.mismatch], ['讀不到', s.unreadable],
      ['低信心', s.low_confidence], ['重讀', s.retries]];
    stats.replaceChildren(...cells.map(([label, n]) => {
      const cell = el('div', 'stat-cell');
      cell.append(el('b', null, String(n)), el('span', null, label));
      return cell;
    }));
  }
  // 異常紀錄：每列可以請 Hermes 分析（目標是這一列的事件，連歷史批次也可以）
  function renderExceptions(view) {
    const rows = exceptionRows(view), why = analysis?.block(view);
    exceptions.replaceChildren(...(rows.length ? rows.map(r => {
      const li = el('li', null);
      li.append(el('time', null, fmt(r.tick)), el('span', null,
        `#${r.seq} ${r.label}${r.piece ? ` · ${r.piece}` : ''}${r.station ? ` · ${r.station}` : ''}${r.operator ? ` · ${r.operator}` : ''}`));
      if (analysis) {
        const button = el('button', 'analyze', '分析');
        Object.assign(button, { type: 'button', disabled: Boolean(why), title: why ?? `請 Hermes 以第 ${r.seq} 筆為焦點查履歷（唯讀）` });
        button.dataset.seq = r.seq;
        li.append(button);
      }
      return li;
    }) : [el('li', 'board-empty', '這一批沒有錯件、停線或處置。')]));
  }
  function renderReplica() {
    if (!analysis) { replica.hidden = true; return; }
    const line = replicaLine(hermesStatus());
    replica.dataset.link = { ok: 'ok', warn: 'pending', down: 'down', off: 'off' }[line.level];
    replica.replaceChildren(el('span', null, line.text));
  }
  function renderMes(view, latency) {
    const s = mesStatus();
    const parts = s ? [`Adapter ${s.adapter}`, s.lastSyncAt ? `最後同步 ${new Date(s.lastSyncAt).toLocaleTimeString('zh-TW', { hour12: false })}` : '還沒同步',
      `未確認 ${s.pending} 筆`] : [offline ?? '連不上生產服務'];
    if (view) {
      const open = view.transactions.filter(t => t.state !== 'confirmed').length;
      parts.push(`本批交易 ${view.transactions.length} 筆，未確認 ${open}`);
    }
    if (latency?.count) parts.push(`更新延遲 p95 ${latency.p95.toFixed(0)} ms · 最大 ${latency.max.toFixed(0)} ms（${latency.count} 次）`);
    mes.dataset.link = s ? (s.pending ? 'pending' : 'ok') : 'down';
    mes.replaceChildren(...parts.map(t => el('span', null, t)));
  }

  // latency：這一批的更新延遲摘要（批次結束後才有）
  function render(latency = null) {
    const view = getView();
    const next = `${viewSignature(view)}|${historical()}|${picked}|${JSON.stringify(mesStatus())}|${latency?.count ?? ''}`
      + `|${JSON.stringify(hermesStatus())}|${view && analysis?.block(view)}`;
    if (next === key) return;
    key = next;
    if (view && picked && !pieceStatus(view).some(p => p.id === picked)) picked = null;
    if (!view) {
      chips.replaceChildren();
      history.replaceChildren(el('p', 'board-empty', offline ?? '還沒有正式批次：套用布局後建立批次，這裡顯示每件工件的履歷。'));
      stats.replaceChildren();
      exceptions.replaceChildren();
    } else { renderChips(view); renderHistory(view); renderStats(view); renderExceptions(view); }
    renderMes(view, latency);
    renderReplica();
  }
  return { render, pick, get picked() { return picked; } };
}
