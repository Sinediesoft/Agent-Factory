// Hermes 面板（P1-5）：畫面與按鈕。通訊、重連、工具執行與狀態都在 hermes-session.js。
// 唯讀分析（P5-4）：模式選單切到履歷查詢；停線面板與看板按「請 Hermes 分析」的進度與未送出原因顯示在輸入框上方，
// 分析回合的使用者訊息下固定顯示目標與送出前的副本狀態，不靠模型轉述。
import { createHermesSession } from './hermes-session.js';
import { ANALYSIS, QUERY_TOOLS } from './hermes-tools.js';
import { createAnalysis, replicaLine } from './production-analysis.js';

const ACTIVE_TEXT = { waiting: '已送出，等待 Hermes…', stopping: '停止中…' };
const CARD_TEXT = {
  running: '讀取中', sending: '送回中', sent: '已送回', done: 'Hermes 已收到', error: 'Hermes 收到錯誤',
  rejected: '伺服器拒收', expired: '已逾時，沒有執行', stopped: '已停止，沒有執行', stale: '舊的執行，沒有執行',
  refused: '唯讀分析，沒有執行',
};
// 履歷查詢由 Agent 讀副本執行，結果直接是 Agent 的回覆
const QUERY_TEXT = { querying: '查詢履歷副本中', done: '已查到', error: '查詢被拒或失敗' };
const PLACEHOLDER = { planning: '場上有幾台模組？', [ANALYSIS]: 'prod-20261220-011 的 P03 走過哪些站？（唯讀，只查履歷副本）' };

// 回 { session, analysis }：session 給三單連續展示送規劃要求與記方案可確認，analysis 給停線面板與看板的分析按鈕。
// 靜態版沒有連線，回 null。queueControl：能不能切展示模式（私有服務不行）。sync(body)：POST /production/sync；statusOf(runId)：看板讀到的履歷同步狀態；
// onChange()：連線、忙碌或分析進度變了（分析按鈕要重畫）
export function mountHermesPanel({ enabled, queueControl = true, draft, commit, compared, onSettled, storage = sessionStorage,
  fetch: fetchFn, sync = async () => ({ ok: false, code: 'offline' }), statusOf, current, onChange = () => {} }) {
  const $ = id => document.getElementById(id);
  const root = $('hermes-panel'), log = $('hermes-log'), input = $('hermes-input'), form = $('hermes-form');
  const sendBtn = $('hermes-send'), stopBtn = $('hermes-stop'), demo = $('hermes-demo'), conn = $('hermes-conn');
  const queueLine = $('hermes-queue'), retryBtn = $('hermes-retry'), modeSelect = $('hermes-mode');
  const jobLine = $('hermes-analysis'), jobText = $('hermes-analysis-text');
  const jobRetry = $('hermes-analysis-retry'), jobDismiss = $('hermes-analysis-dismiss');
  let painted = false;
  demo.closest('label').hidden = !queueControl;
  const changed = () => { render(); onChange(); };
  const session = createHermesSession({ draft, commit, compared, onSettled, storage, onChange: changed,
    ...(fetchFn && { fetch: fetchFn }) });
  const analysis = enabled ? createAnalysis({ session, sync, statusOf, current, onChange: changed }) : null;

  function render() {
    const { state } = session, link = enabled ? session.link : { status: 'disabled', text: '靜態版停用' };
    root.dataset.link = link.status;
    conn.textContent = link.text;
    demo.checked = session.demo;
    const run = state.run, active = session.active(), busy = active || Boolean(state.outbox && !state.outbox.failed);
    const usable = link.status === 'online' || link.status === 'reconnecting';
    const ahead = modeSelect.value === ANALYSIS ? analysis?.freeBlock() : null;
    sendBtn.disabled = !usable || busy || Boolean(ahead);
    sendBtn.title = ahead ?? '';
    input.disabled = !enabled;
    demo.disabled = link.status !== 'online';
    stopBtn.hidden = !active;
    stopBtn.disabled = run?.phase === 'stopping';
    retryBtn.hidden = !(link.status === 'offline' && enabled) && !state.outbox?.failed;
    queueLine.textContent = run?.phase === 'queued' ? `排隊中，前面還有 ${run.ahead} 個` : ACTIVE_TEXT[run?.phase] ?? ahead ?? '';
    queueLine.hidden = !queueLine.textContent;
    modeSelect.disabled = !enabled;
    input.placeholder = PLACEHOLDER[modeSelect.value];
    renderJob();
    renderLog(state);
  }

  // 分析按鈕的進度：補送中、沒送出（原因與重試）。送出後看對話裡的回合
  function renderJob() {
    const job = analysis?.job, target = job?.target ?? job?.focus;
    jobLine.hidden = !job || job.phase === 'sent';
    if (jobLine.hidden) return;
    jobLine.dataset.phase = job.phase;
    const what = target ? `${target.production_run_id} 第 ${target.focus_seq} 筆` : '分析';
    jobText.textContent = job.phase === 'syncing' ? `${what}：補送履歷副本（最多 3 秒）後送出…` : `${what}：${job.reason}`;
    jobRetry.hidden = job.phase !== 'unsent' || !job.focus;
    jobRetry.disabled = Boolean(analysis.block(null));
    jobDismiss.hidden = job.phase !== 'unsent';
  }

  function renderLog(state) {
    const pinned = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
    const turns = [...state.turns];
    if (state.outbox) turns.push({ outbox: state.outbox });
    log.replaceChildren(...turns.map(turn => turn.runId ? reply(turn) : userBubble(turn)));
    if (!turns.length) log.append(note(enabled ? '問 Hermes 產線的事，例如「場上有幾台模組？」。Hermes 會讀目前的草稿布局再回答。'
      : '靜態版沒有 Hermes 連線。要跟 Hermes 對話，請在本機用 npm run dev 開啟。'));
    if (pinned || !painted) log.scrollTop = log.scrollHeight;
    painted = true;
  }
  const el = (tag, cls, text) => Object.assign(document.createElement(tag), cls ? { className: cls } : {}, text !== undefined ? { textContent: text } : {});
  const note = text => el('p', 'hermes-note', text);
  function userBubble(turn) {
    const failed = turn.outbox?.failed ?? turn.failed, bubble = el('div', 'hermes-user', turn.outbox?.text ?? turn.user);
    const facts = turn.outbox?.analysis ?? turn.analysis;
    if (facts) bubble.prepend(analysisTag(facts));
    if (failed) bubble.append(el('small', 'hermes-failed', `送出失敗：${failed}`));
    return bubble;
  }
  // 分析回合固定顯示的目標與副本狀態（送出前那一刻的）
  function analysisTag({ target, replica }) {
    const tag = el('div', 'hermes-analysis-tag');
    tag.append(el('b', null, target ? `唯讀分析 · ${target.production_run_id} · 第 ${target.focus_seq} 筆（點擊時本機 ${target.local_seq} 筆）`
      : '唯讀履歷查詢'));
    if (target) {
      const line = replicaLine(replica);
      tag.append(Object.assign(el('span', 'hermes-replica', line.text), { title: '送出前的履歷副本狀態' }));
      tag.lastChild.dataset.level = line.level;
    }
    return tag;
  }
  function reply(turn) {
    const wrap = el('div', 'hermes-reply');
    for (const part of turn.parts) {
      if (part.type === 'text') wrap.append(el('p', 'hermes-text', part.text));
      else {
        const card = el('div', 'hermes-card');
        card.dataset.status = part.status;
        const text = (QUERY_TOOLS.has(part.name) && QUERY_TEXT[part.status]) || CARD_TEXT[part.status];
        card.append(el('code', '', part.name), el('span', 'hermes-card-status', text ?? part.status));
        if (part.note) card.append(el('small', '', part.note));
        wrap.append(card);
      }
    }
    if (!turn.parts.length && turn.runId === session.state.run?.id && session.active()) wrap.append(note('Hermes 思考中…'));
    const end = { stopped: '已停止。', error: `Hermes 出錯：${turn.error ?? '沒有說明'}`,
      lost: `這次規劃無法續傳，請重新提問：${turn.error}` }[turn.end];
    if (end) wrap.append(Object.assign(note(end), { className: 'hermes-note hermes-end' }));
    return wrap;
  }

  if (!enabled) {
    form.addEventListener('submit', event => event.preventDefault());
    render();
    return null;
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    const text = input.value.trim();
    if (!text || sendBtn.disabled || (modeSelect.value === ANALYSIS && analysis?.freeBlock())) return;
    if (session.send(text, modeSelect.value === ANALYSIS ? {} : null)) input.value = '';
  });
  modeSelect.addEventListener('change', render);
  jobRetry.addEventListener('click', () => analysis.retry());
  jobDismiss.addEventListener('click', () => analysis.dismiss());
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) form.requestSubmit();
  });
  stopBtn.addEventListener('click', () => session.stop());
  demo.addEventListener('change', () => session.setDemo(demo.checked));
  retryBtn.addEventListener('click', () => session.retry());

  render();
  session.start();
  return { session, analysis, render };
}
