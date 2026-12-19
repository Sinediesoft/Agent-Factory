// Hermes 面板（P1-5）：經 Vite 中介 /hermes/* 跟 Mail-Agent 的 factory 對話，Hermes 呼叫的工具交給 hermes-tools.js。
//
// 面板狀態存在 sessionStorage，重新整理後接著用：
// - outbox：已決定送出、還沒拿到 run_id 的訊息。斷線或重新整理都用同一個 client_request_id 重送，伺服器回原本的 run_id。
// - run：目前跟著的執行與最後處理完的 SSE 游標。重連時帶 Last-Event-ID 從游標後面接，續傳不了就停在 lost，不自動重送。
// - turns：畫面上的對話。只有目前這次執行的事件會寫進它的回合，舊執行的事件丟掉。
// Hermes 連線狀態只描述這條通訊，跟本機的生產回放無關；停止對話不會動到回放。
import { createToolRunner, draftContext } from './hermes-tools.js';

const API = '/hermes';
const STATE_KEY = 'agentFactory.hermes.v1';
const KEEP_TURNS = 30;
const ACTIVE = new Set(['waiting', 'queued', 'running', 'stopping']);
const RETRY_MS = [1000, 2000, 4000, 8000, 15000];
const PHASE_OF = { done: 'done', stopped: 'stopped', interrupted: 'stopped', error: 'error' };

const CARD_TEXT = {
  running: '讀取中', sending: '送回中', sent: '已送回', done: 'Hermes 已收到', error: 'Hermes 收到錯誤',
  rejected: '伺服器拒收', expired: '已逾時，沒有執行', stopped: '已停止，沒有執行', stale: '舊的執行，沒有執行',
};

// SSE：把位元組串流切成 { id, event, data }。註解（: ping）略過。
export async function* sseFrames(stream) {
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '', frame = { data: [] };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buffer += value;
    for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
      const line = buffer.slice(0, nl).replace(/\r$/, '');
      buffer = buffer.slice(nl + 1);
      if (line === '') {
        if (frame.event || frame.data.length) yield { id: frame.id, event: frame.event ?? 'message', data: frame.data.join('\n') };
        frame = { data: [] };
      } else if (!line.startsWith(':')) {
        const i = line.indexOf(':'), field = i < 0 ? line : line.slice(0, i), val = i < 0 ? '' : line.slice(i + 1).replace(/^ /, '');
        if (field === 'data') frame.data.push(val);
        else if (field === 'event' || field === 'id') frame[field] = val;
      }
    }
  }
}

// 一個 SSE 事件寫進目前的執行與它的回合
function apply(state, type, data) {
  const run = state.run, turn = state.turns.findLast(t => t.runId === run.id);
  const card = id => turn.parts.find(p => p.type === 'tool' && p.callId === id);
  switch (type) {
    case 'queued': if (run.phase !== 'stopping') Object.assign(run, { phase: 'queued', ahead: data.ahead }); break;
    case 'started': if (run.phase !== 'stopping') Object.assign(run, { phase: 'running', ahead: 0 }); break;
    case 'text': {
      const last = turn.parts.at(-1);
      if (last?.type === 'text') last.text += data.text; else turn.parts.push({ type: 'text', text: data.text });
      break;
    }
    case 'tool_call': turn.parts.push({ type: 'tool', callId: data.id, name: data.name, status: 'running' }); break;
    case 'tool_result': {
      const c = card(data.call_id);
      if (c) Object.assign(c, { status: data.is_error ? 'error' : 'done', note: data.text.split('\n')[0] });
      break;
    }
    case 'run_done':
      Object.assign(run, { phase: PHASE_OF[data.status] ?? 'done', error: data.error });
      Object.assign(turn, { end: run.phase, error: data.error });
      break;
  }
}

function loadState(storage) {
  try {
    const saved = JSON.parse(storage.getItem(STATE_KEY));
    if (saved && Array.isArray(saved.turns)) return saved;
  } catch { /* 壞掉就重來 */ }
  return { conversationId: null, outbox: null, run: null, turns: [] };
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const seg = encodeURIComponent; // 路徑段的 ID 來自伺服器與 Hermes，不讓 ../ 之類的字元改變路徑
const errorOf = async res => { try { return (await res.json()).error ?? `HTTP ${res.status}`; } catch { return `HTTP ${res.status}`; } };

export function mountHermesPanel({ enabled, layout, draft, storage = sessionStorage }) {
  const $ = id => document.getElementById(id);
  const root = $('hermes-panel'), log = $('hermes-log'), input = $('hermes-input'), form = $('hermes-form');
  const sendBtn = $('hermes-send'), stopBtn = $('hermes-stop'), demo = $('hermes-demo'), conn = $('hermes-conn');
  const queueLine = $('hermes-queue'), retryBtn = $('hermes-retry');
  let state = loadState(storage), link = { status: 'checking', text: '檢查連線…' }, follower = null, painted = false;

  const save = () => {
    state.turns = state.turns.slice(-KEEP_TURNS);
    try { storage.setItem(STATE_KEY, JSON.stringify(state)); } catch { /* 存不下就只留在記憶體 */ }
  };
  const setLink = (status, text) => { link = { status, text }; render(); };
  const active = () => Boolean(state.run && ACTIVE.has(state.run.phase));
  const api = (method, path, body, headers = {}, signal) => fetch(API + path, {
    method, signal, body: body && JSON.stringify(body),
    headers: { ...(body && { 'content-type': 'application/json' }), ...headers },
  });

  const runner = createToolRunner({
    storage,
    send: async (runId, callId, body) => {
      const res = await api('POST', `/runs/${seg(runId)}/tool-results/${seg(callId)}`, body);
      if (res.ok) return { status: 'accepted' };
      if (res.status === 404 || res.status === 409) return { status: 'rejected', error: await errorOf(res) };
      throw new Error(`HTTP ${res.status}`); // 502、503：之後重送
    },
  });

  function setCard(runId, callId, patch) {
    const card = state.turns.findLast(t => t.runId === runId)?.parts.find(p => p.type === 'tool' && p.callId === callId);
    if (card && !['done', 'error'].includes(card.status)) Object.assign(card, patch);
  }
  const cardPatch = record => record.state === 'delivered' ? { status: 'sent' }
    : record.state === 'rejected' ? { status: 'rejected', note: record.reason }
    : { status: 'sending', note: record.body.ok ? undefined : record.body.text };

  function runTool(call) {
    const run = state.run;
    const env = { runId: run.id, stopped: run.phase === 'stopping', context: draftContext(draft()), now: Date.now() };
    const { record, skipped, sent } = runner.handle(call, env, { layout });
    if (skipped) return setCard(run.id, call.id, { status: skipped });
    setCard(run.id, call.id, cardPatch(record));
    sent.then(done => { setCard(call.run_id, call.id, cardPatch(done)); save(); render(); });
  }

  // 一個 SSE 事件：先處理（工具結果先存好），再推進游標並存檔，重新整理時才不會漏掉或重做
  function onFrame(runId, frame) {
    if (state.run?.id !== runId) return false;
    if (frame.event === 'end') return true;
    const seq = Number(frame.id);
    if (!(seq > state.run.cursor)) return false; // 已處理過的重播
    const data = JSON.parse(frame.data);
    apply(state, frame.event, data);
    if (frame.event === 'tool_call') runTool(data);
    state.run.cursor = seq;
    if (!active()) runner.forget(runId);
    save(); render();
    return !active();
  }

  async function follow(runId) {
    follower?.abort();
    const controller = follower = new AbortController();
    for (let attempt = 0; state.run?.id === runId && active() && !controller.signal.aborted; attempt++) {
      if (attempt) await wait(RETRY_MS[Math.min(attempt - 1, RETRY_MS.length - 1)]);
      let res;
      try {
        const cursor = state.run.cursor;
        res = await api('GET', `/runs/${seg(runId)}/events`, null, cursor ? { 'Last-Event-ID': String(cursor) } : {}, controller.signal);
      } catch {
        if (controller.signal.aborted) return;
        setLink('reconnecting', '串流中斷，重新連線中…'); continue;
      }
      if (res.status === 404 || res.status === 409) { // 續傳不了：停在這裡，不自動重送新任務
        Object.assign(state.run, { phase: 'lost', error: await errorOf(res) });
        Object.assign(state.turns.findLast(t => t.runId === runId) ?? {}, { end: 'lost', error: state.run.error });
        runner.forget(runId); save(); render(); return;
      }
      if (!res.ok) { setLink('reconnecting', `Hermes 暫時連不上（${await errorOf(res)}），重新連線中…`); continue; }
      attempt = 0;
      setLink('online', '已連線');
      try {
        for await (const frame of sseFrames(res.body)) if (onFrame(runId, frame)) { controller.abort(); return; }
      } catch { if (controller.signal.aborted) return; }
      setLink('reconnecting', '串流中斷，重新連線中…');
    }
  }

  // 用 outbox 的 client_request_id 送出；網路或 Hermes 暫時不通時重試，伺服器回原本的 run_id
  async function post() {
    const box = state.outbox;
    delete box.failed;
    render();
    for (let attempt = 0; state.outbox === box; attempt++) {
      if (attempt >= RETRY_MS.length) { box.failed = '送不出去，Hermes 一直沒有回應。'; save(); return render(); }
      if (attempt) await wait(RETRY_MS[attempt - 1]);
      try {
        if (!state.conversationId) {
          const res = await api('POST', '/conversations', {});
          if (res.status !== 201) { if (res.status >= 500) continue; box.failed = await errorOf(res); save(); return render(); }
          state.conversationId = (await res.json()).id; save();
        }
        const res = await api('POST', `/conversations/${seg(state.conversationId)}/messages`,
          { text: box.text, client_request_id: box.id, context: box.context });
        if (res.status === 202) {
          const { run_id: runId } = await res.json();
          state.outbox = null;
          state.run = { id: runId, context: box.context, cursor: 0, phase: 'waiting', ahead: 0 };
          state.turns.push({ user: box.text }, { runId, parts: [] });
          save(); render(); follow(runId); return;
        }
        if (res.status === 404) { state.conversationId = null; continue; } // 對話不見了：開新的，同一個 ID 再送
        if (res.status >= 500) { setLink('reconnecting', `Hermes 暫時連不上（${await errorOf(res)}）`); continue; }
        box.failed = await errorOf(res); save(); return render(); // 400、409、413、422：重送也不會過
      } catch {
        setLink('reconnecting', '送出時斷線，重試中…');
      }
    }
  }

  async function checkLink() {
    setLink('checking', '檢查連線…');
    try {
      const res = await api('GET', '/queue');
      if (!res.ok) return setLink('offline', res.status === 503 ? '未設定 Hermes 密鑰（.env.local）' : await errorOf(res));
      demo.checked = (await res.json()).mode === 'demo';
      setLink('online', '已連線');
    } catch {
      setLink('offline', '連不上本機 dev server');
    }
  }

  function render() {
    root.dataset.link = link.status;
    conn.textContent = link.text;
    const run = state.run, busy = active() || Boolean(state.outbox && !state.outbox.failed);
    const usable = link.status === 'online' || link.status === 'reconnecting';
    sendBtn.disabled = !usable || busy;
    input.disabled = !enabled;
    demo.disabled = link.status !== 'online';
    stopBtn.hidden = !active();
    stopBtn.disabled = run?.phase === 'stopping';
    retryBtn.hidden = !(link.status === 'offline' && enabled) && !state.outbox?.failed;
    queueLine.textContent = { waiting: '已送出，等待 Hermes…', queued: `排隊中，前面還有 ${run?.ahead} 個`,
      stopping: '停止中…' }[run?.phase] ?? '';
    queueLine.hidden = !queueLine.textContent;
    renderLog();
  }

  function renderLog() {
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
    if (!turn.parts.length && turn.runId === state.run?.id && active()) wrap.append(note('Hermes 思考中…'));
    const end = { stopped: '已停止。', error: `Hermes 出錯：${turn.error ?? '沒有說明'}`,
      lost: `這次規劃無法續傳，請重新提問：${turn.error}` }[turn.end];
    if (end) wrap.append(Object.assign(note(end), { className: 'hermes-note hermes-end' }));
    return wrap;
  }

  if (!enabled) {
    link = { status: 'disabled', text: '靜態版停用' };
    form.addEventListener('submit', event => event.preventDefault());
    return render();
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    const text = input.value.trim();
    if (!text || sendBtn.disabled) return;
    input.value = '';
    if (state.outbox?.failed) state.turns.push({ user: state.outbox.text, failed: state.outbox.failed });
    state.outbox = { id: crypto.randomUUID(), text, context: draftContext(draft()) };
    save(); post();
  });
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) form.requestSubmit();
  });
  stopBtn.addEventListener('click', async () => {
    if (!active()) return;
    state.run.phase = 'stopping'; save(); render();
    try { await api('POST', `/runs/${seg(state.run.id)}/stop`, {}); } catch { /* 串流會帶回 run_done；斷線時重連後再看 */ }
  });
  demo.addEventListener('change', async () => {
    const mode = demo.checked ? 'demo' : 'fifo';
    try {
      const res = await api('PUT', '/queue', { mode });
      if (!res.ok) throw new Error();
    } catch { demo.checked = !demo.checked; }
  });
  retryBtn.addEventListener('click', async () => {
    await checkLink();
    if (state.outbox?.failed && link.status === 'online') post();
  });

  render();
  checkLink().then(() => {
    if (state.outbox && !state.outbox.failed) post();
    else if (active()) { runner.resend(state.run.id).then(() => { save(); render(); }); follow(state.run.id); }
  });
}
