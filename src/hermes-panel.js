// Hermes 面板（P1-5）：畫面與按鈕。通訊、重連、工具執行與狀態都在 hermes-session.js。
import { createHermesSession } from './hermes-session.js';

const ACTIVE_TEXT = { waiting: '已送出，等待 Hermes…', stopping: '停止中…' };
const CARD_TEXT = {
  running: '讀取中', sending: '送回中', sent: '已送回', done: 'Hermes 已收到', error: 'Hermes 收到錯誤',
  rejected: '伺服器拒收', expired: '已逾時，沒有執行', stopped: '已停止，沒有執行', stale: '舊的執行，沒有執行',
};

// 回 session（三單連續展示用它送規劃要求與記方案可確認）；靜態版沒有連線，回 null
export function mountHermesPanel({ enabled, draft, commit, compared, onSettled, storage = sessionStorage }) {
  const $ = id => document.getElementById(id);
  const root = $('hermes-panel'), log = $('hermes-log'), input = $('hermes-input'), form = $('hermes-form');
  const sendBtn = $('hermes-send'), stopBtn = $('hermes-stop'), demo = $('hermes-demo'), conn = $('hermes-conn');
  const queueLine = $('hermes-queue'), retryBtn = $('hermes-retry');
  let painted = false;
  const session = createHermesSession({ draft, commit, compared, onSettled, storage, onChange: () => render() });

  function render() {
    const { state } = session, link = enabled ? session.link : { status: 'disabled', text: '靜態版停用' };
    root.dataset.link = link.status;
    conn.textContent = link.text;
    demo.checked = session.demo;
    const run = state.run, active = session.active(), busy = active || Boolean(state.outbox && !state.outbox.failed);
    const usable = link.status === 'online' || link.status === 'reconnecting';
    sendBtn.disabled = !usable || busy;
    input.disabled = !enabled;
    demo.disabled = link.status !== 'online';
    stopBtn.hidden = !active;
    stopBtn.disabled = run?.phase === 'stopping';
    retryBtn.hidden = !(link.status === 'offline' && enabled) && !state.outbox?.failed;
    queueLine.textContent = run?.phase === 'queued' ? `排隊中，前面還有 ${run.ahead} 個` : ACTIVE_TEXT[run?.phase] ?? '';
    queueLine.hidden = !queueLine.textContent;
    renderLog(state);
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
    if (failed) bubble.append(el('small', 'hermes-failed', `送出失敗：${failed}`));
    return bubble;
  }
  function reply(turn) {
    const wrap = el('div', 'hermes-reply');
    for (const part of turn.parts) {
      if (part.type === 'text') wrap.append(el('p', 'hermes-text', part.text));
      else {
        const card = el('div', 'hermes-card');
        card.dataset.status = part.status;
        card.append(el('code', '', part.name), el('span', 'hermes-card-status', CARD_TEXT[part.status] ?? part.status));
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
    if (!text || sendBtn.disabled) return;
    if (session.send(text)) input.value = '';
  });
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) form.requestSubmit();
  });
  stopBtn.addEventListener('click', () => session.stop());
  demo.addEventListener('change', () => session.setDemo(demo.checked));
  retryBtn.addEventListener('click', () => session.retry());

  render();
  session.start();
  return session;
}
