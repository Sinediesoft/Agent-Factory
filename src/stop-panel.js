// 停線面板（P3-5，主企劃 7.1.1）：原因、站點、工件、預期與實讀、重試次數、待確認交易、操作人，和依原因啟用的處置。
// 每個按鈕能不能按都問驅動端的 dispositions（production-run.js，跟批次帳寫入前同一個 check），這裡只畫與接按鈕。
// 操作人存在瀏覽器（D6），預設「本機操作員」。
import { trackingId } from './domain/event-ids.js';
import { ticksToSeconds } from './config.js';
import { MES_STOP } from './production-run.js';
import { parseCode } from './recognition.js';
import { STOP_TEXT } from './production-bar.js';
import { stopFocus } from './production-analysis.js';

const OPERATOR_KEY = 'agentFactory.operator.v1', DEFAULT_OPERATOR = '本機操作員';
const CALL_TEXT = { get_dispatch: '派工查詢', track_in: '進站', track_out: '出站', publish_schedule: '派工發布' };
const RESULT_TEXT = { match: '一致', mismatch: '錯件', unreadable: '讀不到', low_confidence: '低信心' };
// dispositions 回的原因代碼 → 按鈕停用時的說明
const BLOCK_TEXT = { not_allowed: '這個停線原因不用這個處置', release_forbidden: '錯件或 MES 失敗不能人工放行',
  note_required: '人工放行要填理由', operator_required: '要填操作人', cause_unresolved: '停線原因還沒排除',
  mes_pending: '還有 MES 交易沒確認', repeat: '這一道已經做過', not_read: '還沒讀過，不能放行', not_tracked_in: '這一道已經過了辨識',
  no_piece: '這次停線沒有停在某一件工件上', isolated: '這件已經隔離', unpublished: '改排的新版 MES 還沒確認，先按重試 MES' };
export const ACTION_TEXT = { replace: '換件', release: '人工放行', retry_mes: '重試 MES' };

const fmt = tick => {
  const s = Math.floor(ticksToSeconds(tick));
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map(n => String(n).padStart(2, '0')).join(':');
};
const pct = v => `${Math.round(v * 100)}%`;
const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
};

// 面板要寫的事實：view 是批次帳 GET /runs/{id} 的結果（停線中）。純函式
export function stopFacts(view) {
  const { run, state, transactions, events } = view, lock = state.interlock;
  // 從新到舊找：隔離後（P3-6）停線那一道可能已不在生效版本裡
  const op = lock.operation_id && run.revisions.toReversed().flatMap(r => r.operations).find(o => o.id === lock.operation_id);
  const reads = op ? state.operations[op.id].recognitions : [], last = reads.at(-1);
  const facts = [['原因', `${STOP_TEXT[lock.reason] ?? lock.reason}${lock.call ? `（${CALL_TEXT[lock.call]}${lock.code ? ` ${lock.code}` : ''}）` : ''}`]];
  if (op) facts.push(['站點', `${op.station} · ${op.step}`], ['工件', `${op.piece} · ${op.id}`]);
  facts.push(['時刻', fmt(lock.sim_tick)]);
  if (last) {
    const dm = last.reading.datamatrix, ocr = last.reading.ocr, serial = parseCode(dm.text)?.piece;
    facts.push(['預期', last.expected_piece],
      ['實讀', `微碼 ${dm.text ? `${serial ?? '格式不符'}（${dm.text}）` : '讀不到'} ${pct(dm.confidence)} · 字元 ${ocr.text ?? '讀不到'} ${pct(ocr.confidence)} → ${RESULT_TEXT[last.result]}`]);
  }
  if (op && !MES_STOP.has(lock.reason) && reads.length) facts.push(['辨識次數', `${reads.length} 次（自動上限 ${run.settings.recognitionRetries + 1} 次）`]);
  if (MES_STOP.has(lock.reason) && op && lock.call) {
    const t = lock.call !== 'get_dispatch' && transactions.find(x => x.event_id === trackingId(run.id, op.id, lock.call));
    facts.push(['MES 次數', t ? `${t.attempts} 次（自動上限 ${t.attempts + t.retries_left} 次）${t.state === 'confirmed' ? ' · 已確認' : ''}`
      : lock.call === 'get_dispatch' ? `自動 ${run.settings.mes.retries + 1} 次都沒回應` : 'MES 拒收，沒有記帳']);
  }
  // 改排（P3-6）：生效中的版本、MES 確認了沒、隔離了哪幾件
  if (state.revision > 1) facts.push(['派工版本', `第 ${state.revision} 版 · MES ${state.published >= state.revision ? '已確認' : '還沒確認'}`]);
  if (state.isolated.length) facts.push(['隔離', state.isolated.join('、')]);
  const pending = transactions.filter(t => t.state !== 'confirmed');
  facts.push(['待確認交易', pending.length ? pending.map(t => `${t.event_id.slice(run.id.length + 1)} 第 ${t.attempts} 次${t.last_error ? ` ${t.last_error}` : ''}`).join('、') : '沒有']);
  // 這次停線之後的處置：人做的（帶操作人）與 MES 重試後入帳的報工
  const from = events.findLastIndex(e => e.type === 'interlock.raised');
  const log = events.slice(from + 1).filter(e => e.operator || e.type.startsWith('mes.') || e.type === 'schedule.published')
    .map(e => ({ seq: e.seq, tick: e.sim_tick, operator: e.operator ?? 'MES',
    text: e.type === 'recognition.completed' ? `重新辨識第 ${e.attempt} 次 → ${RESULT_TEXT[e.result]}`
      : e.type === 'schedule.revised' ? `隔離 ${e.piece}，發布第 ${e.revision} 版派工`
      : e.type === 'schedule.published' ? `第 ${e.schedule_revision} 版派工確認`
      : e.type === 'intervention.recorded' ? `${ACTION_TEXT[e.action]}${e.note ? `：${e.note}` : ''}${e.result ? ` → ${e.result === 'ok' ? '成功' : e.result}` : ''}`
      : `${CALL_TEXT[e.type.slice(4)]}確認入帳 · ${e.operation_id}` }));
  return { facts, log };
}

// production：驅動端；storage：存操作人（localStorage）。
// analysis：production-analysis.js 的控制器（P5-4），以這次停線為焦點請 Hermes 分析；null 是靜態版，不顯示按鈕。
// 分析跟處置互不影響：分析中、Hermes 忙或連不上，處置按鈕照常可以按
export function mountStopPanel({ production, analysis = null, storage = localStorage }) {
  const $ = id => document.getElementById(id);
  const root = $('stop-panel'), factsEl = $('stop-facts'), logEl = $('stop-log');
  const operatorEl = $('stop-operator'), noteEl = $('stop-note');
  const buttons = { reread: $('stop-reread'), replace: $('stop-replace'), retry_mes: $('stop-retry'), release: $('stop-release'),
    isolate: $('stop-isolate'), resume: $('stop-resume'), terminate: $('stop-terminate') };
  const analyze = $('stop-analyze');
  analyze.hidden = !analysis;
  analyze.addEventListener('click', () => {
    const batch = production.batch, seq = batch && stopFocus(batch);
    if (seq) analysis.ask(batch, seq);
  });
  let key = '';
  try { operatorEl.value = storage.getItem(OPERATOR_KEY) || DEFAULT_OPERATOR; } catch { operatorEl.value = DEFAULT_OPERATOR; }
  const form = () => ({ operator: operatorEl.value.trim(), note: noteEl.value });
  operatorEl.addEventListener('input', () => {
    try { storage.setItem(OPERATOR_KEY, operatorEl.value.trim()); } catch { /* 存不了就只留在這一頁 */ }
    renderButtons();
  });
  noteEl.addEventListener('input', renderButtons);
  const after = promise => promise?.then(() => { if (production.status() !== 'stopped' || !production.error) noteEl.value = ''; render(); });
  buttons.reread.addEventListener('click', () => production.reread(form().operator));
  buttons.replace.addEventListener('click', () => production.replace(form().operator));
  buttons.retry_mes.addEventListener('click', () => production.retryMes(form().operator));
  buttons.release.addEventListener('click', () => after(production.release(form().operator, form().note)));
  buttons.isolate.addEventListener('click', () => {
    const { state } = production.batch, op = state.interlock.operation_id;
    if (confirm(`隔離 ${op}？工件從機台人工取出、不再加工，從停線時刻重排第 ${state.revision + 1} 版派工；MES 確認後再按恢復生產。`))
      production.isolate(form().operator)?.then(render);
  });
  buttons.resume.addEventListener('click', () => production.resume(form().operator));
  buttons.terminate.addEventListener('click', () => {
    const { operator, note } = form();
    if (confirm(`終止批次 ${production.batch.run.id}？終止後沒有後續加工，未完成的工件不算完工。${note.trim() ? `\n原因：${note.trim()}` : ''}`))
      after(production.terminate('operator', { operator, note }));
  });

  function renderButtons() {
    const can = production.dispositions(form());
    if (!can) return;
    const guide = $('stop-guide');
    const next = !can.resume ? '停線原因已排除。確認後按「恢復生產」繼續。'
      : can.resume === 'cause_unresolved' && !can.reread && production.batch.state.interlock.reason === 'mismatch'
        ? '換件後請按「重新辨識」。讀值一致後，才能恢復生產。' : '';
    if (guide.textContent !== next) guide.textContent = next;
    guide.hidden = !next;
    for (const [action, button] of Object.entries(buttons)) {
      const blocked = can[action];
      button.disabled = Boolean(blocked) || production.busy || Boolean(production.readOnly);
      button.title = blocked ? BLOCK_TEXT[blocked] ?? blocked : production.readOnly ?? '';
      // 用不到的處置收起來；人工放行在重讀耗盡時才有意義，錯件與 MES 停線留著灰的按鈕，說明為什麼不能放行
      button.hidden = (blocked === 'not_allowed' && action !== 'release') || (blocked === 'no_piece' && action === 'isolate');
    }
  }

  function render() {
    const batch = production?.batch, stopped = batch?.state.status === 'stopped';
    root.hidden = !stopped;
    if (!stopped) { key = ''; return; }
    const next = `${batch.run.id}:${batch.state.seq}:${batch.transactions.map(t => `${t.state}${t.attempts}`).join(',')}:${production.isolation?.totalMs ?? ''}`;
    if (next !== key) {
      key = next;
      const { facts, log } = stopFacts(batch);
      factsEl.replaceChildren(...facts.flatMap(([k, v]) => [el('dt', null, k), el('dd', null, v)]));
      const rows = log.map(r => el('li', null, `${fmt(r.tick)} · ${r.operator} · ${r.text}`));
      const iso = production.isolation;
      if (iso?.revision === batch.state.revision)
        rows.push(el('li', 'muted', `重排 ${iso.computeMs.toFixed(0)} ms，到 MES ${iso.published ? '確認' : '回覆'} ${(iso.totalMs / 1000).toFixed(2)} 秒`));
      logEl.replaceChildren(...(rows.length ? rows
        : [el('li', 'muted', '還沒有處置。處置完要按「恢復生產」才會繼續，播放鍵解不開停線。')]));
    }
    renderButtons();
    if (analysis) {
      const why = production.readOnly ?? analysis.block(batch);
      analyze.disabled = Boolean(why);
      analyze.title = why ?? `以第 ${stopFocus(batch)} 筆停線為焦點，請 Hermes 用唯讀工具查履歷`;
    }
  }
  return { render };
}
