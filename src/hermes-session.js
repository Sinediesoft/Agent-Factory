// Hermes 對話的通訊與狀態（P1-5 寫成，P1-6 從面板拆出來，才能不靠 DOM 測重連與跨單）。
// 經 Vite 中介 /hermes/* 跟 Mail-Agent 的 factory 對話，Hermes 呼叫的工具交給 hermes-tools.js。
//
// 狀態存在 storage（sessionStorage），重新整理後接著用：
// - outbox：已決定送出、還沒拿到 run_id 的訊息。斷線或重新整理都用同一個 client_request_id 重送，伺服器回原本的 run_id。
// - run：目前跟著的執行與最後處理完的 SSE 游標。重連時帶 Last-Event-ID 從游標後面接，續傳不了就停在 lost，不自動重送。
// - turns：畫面上的對話。只有目前這次執行的事件會寫進它的回合，舊執行的事件丟掉。
// - timeline：送出、排隊、開始、工具收到與回傳、方案可確認的時間點，依請求與呼叫 ID 關聯（hermes-timing.js）。
// Hermes 連線狀態只描述這條通訊，跟本機的生產狀態無關；停止對話只送 /runs/{id}/stop，不會動到生產。
import { ANALYSIS, createToolRunner, draftContext, QUERY_TOOLS } from './hermes-tools.js';
import { mark } from './hermes-timing.js';

const API = '/hermes';
const STATE_KEY = 'agentFactory.hermes.v1';
const KEEP_TURNS = 30;
const KEEP_MARKS = 300;
const ACTIVE = new Set(['waiting', 'queued', 'running', 'stopping']);
const RETRY_MS = [1000, 2000, 4000, 8000, 15000];
const PHASE_OF = { done: 'done', stopped: 'stopped', interrupted: 'stopped', error: 'error' };
const FINAL = new Set([400, 404, 409, 413, 422]); // 重送也不會過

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
    if (saved && Array.isArray(saved.turns)) return { timeline: [], ...saved };
  } catch { /* 壞掉就重來 */ }
  return { conversationId: null, outbox: null, run: null, turns: [], timeline: [] };
}

const seg = encodeURIComponent; // 路徑段的 ID 來自伺服器與 Hermes，不讓 ../ 之類的字元改變路徑
const errorOf = async res => { try { return (await res.json()).error ?? `HTTP ${res.status}`; } catch { return `HTTP ${res.status}`; } };

// draft()：目前的草稿（plan-state.js 的 Draft），工具讀它。commit(change)：寫入工具成功時把改動寫回草稿（editDraft）。
// compared(comparison)：compare_options 的試算交給方案表。
// onSettled({ request, phase, error })：一次請求結束（done、stopped、error、lost，或送不出去的 failed），三單連續展示靠它接下一步。
// clock：單調時鐘，記時間點用；重新整理後 performance.now() 歸零，所以加上 timeOrigin。
export function createHermesSession({
  draft, commit, compared = () => {}, storage, onChange = () => {}, onSettled = () => {},
  fetch: fetchFn = (...args) => fetch(...args),
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = Date.now,
  clock = () => performance.timeOrigin + performance.now(),
  newId = () => crypto.randomUUID(),
}) {
  let state = loadState(storage), link = { status: 'checking', text: '檢查連線…' }, demo = false, follower = null;

  const save = () => {
    state.turns = state.turns.slice(-KEEP_TURNS);
    state.timeline = state.timeline.slice(-KEEP_MARKS);
    try { storage.setItem(STATE_KEY, JSON.stringify(state)); } catch { /* 存不下就只留在記憶體 */ }
  };
  const changed = () => onChange();
  const settle = (request, phase, error) => onSettled({ request, phase, error });
  const setLink = (status, text) => { link = { status, text }; changed(); };
  const active = () => Boolean(state.run && ACTIVE.has(state.run.phase));
  const at = (point, request, call) => mark(state.timeline, point, request, clock(), call);
  const api = (method, path, body, headers = {}, signal) => fetchFn(API + path, {
    method, signal, body: body && JSON.stringify(body),
    headers: { ...(body && { 'content-type': 'application/json' }), ...headers },
  });

  const runner = createToolRunner({
    storage,
    send: async (runId, callId, body) => {
      const res = await api('POST', `/runs/${seg(runId)}/tool-results/${seg(callId)}`, body);
      if (res.ok) return { status: 'accepted' };
      if (FINAL.has(res.status)) return { status: 'rejected', error: await errorOf(res) };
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

  // 送達（收據回來）時記回傳時間；補送的也算，同一個呼叫只記第一次
  function delivered(runId, request, callId, done) {
    if (done.state === 'delivered' && request) at('tool_returned', request, callId);
    setCard(runId, callId, cardPatch(done)); save(); changed();
  }

  // CR-07：Hermes 寫入草稿後（結果版號 rN 已送回），草稿存檔失敗、重新整理後讀回較舊的版號：
  // Hermes 以為改動在，草稿裡卻沒有。這次規劃不能沿用，停在 lost，提示重新規劃。回傳要不要通知伺服器停止
  function reconcile() {
    const wrote = state.run?.wrote, now = draft();
    if (!wrote || wrote.draftId !== now.id || now.revision >= wrote.revision) return false;
    const running = active(), error = `草稿沒有存下來：Hermes 改到 r${wrote.revision}，重新整理後草稿是 r${now.revision}，請重新規劃`;
    Object.assign(state.run, { phase: 'lost', error });
    Object.assign(state.turns.findLast(t => t.runId === state.run.id) ?? {}, { end: 'lost', error });
    runner.forget(state.run.id);
    save();
    return running;
  }

  function runTool(call) {
    const run = state.run;
    if (run.context?.mode === ANALYSIS || QUERY_TOOLS.has(call.name)) {
      // 履歷查詢在 Agent 讀副本執行：只畫卡片，結果看 tool_result，不送 tool-results。分析工作的其他呼叫一律不執行
      setCard(run.id, call.id, QUERY_TOOLS.has(call.name) ? { status: 'querying' }
        : { status: 'refused', note: '唯讀分析不能改草稿，前端沒有執行' });
      return;
    }
    at('tool_received', run.request, call.id);
    const env = { runId: run.id, stopped: run.phase === 'stopping', context: draftContext(draft()), now: now() };
    const { record, skipped, sent } = runner.handle(call, env, { draft, commit, compared });
    if (skipped) return setCard(run.id, call.id, { status: skipped });
    const body = record.body;
    if (body.ok && body.result_revision > body.context.draft_revision)
      run.wrote = { draftId: body.context.draft_id, revision: body.result_revision };
    setCard(run.id, call.id, cardPatch(record));
    sent.then(done => delivered(call.run_id, run.request, call.id, done));
  }

  function resend(run) {
    const request = run.request;
    return runner.resend(run.id).then(records => records.forEach(done => done && delivered(run.id, request, done.callId, done)));
  }

  // 一個 SSE 事件：先處理（工具結果先存好），再推進游標並存檔，重新整理時才不會漏掉或重做
  function onFrame(runId, frame) {
    if (state.run?.id !== runId) return false;
    if (frame.event === 'end') return true;
    const seq = Number(frame.id);
    if (!(seq > state.run.cursor)) return false; // 已處理過的重播
    const data = JSON.parse(frame.data);
    apply(state, frame.event, data);
    const request = state.run.request;
    if (frame.event === 'queued') at('queued', request);
    if (frame.event === 'started') at('started', request);
    if (frame.event === 'run_done' && data.status === 'done') at('run_done', request);
    if (frame.event === 'tool_call') runTool(data);
    state.run.cursor = seq;
    if (!active()) runner.forget(runId);
    save(); changed();
    if (!active()) settle(request, state.run.phase, state.run.error);
    return !active();
  }

  async function follow(runId) {
    follower?.abort();
    const controller = follower = new AbortController();
    for (let attempt = 0; state.run?.id === runId && active() && !controller.signal.aborted; attempt++) {
      if (attempt) await wait(RETRY_MS[Math.min(attempt - 1, RETRY_MS.length - 1)]);
      if (controller.signal.aborted) return;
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
        runner.forget(runId); save(); changed(); settle(state.run.request, 'lost', state.run.error); return;
      }
      if (!res.ok) { setLink('reconnecting', `Hermes 暫時連不上（${await errorOf(res)}），重新連線中…`); continue; }
      attempt = 0;
      setLink('online', '已連線');
      resend(state.run); // 斷線前送出、收據沒回來的結果再送一次（伺服器回原收據，不會重算）
      try {
        for await (const frame of sseFrames(res.body)) if (onFrame(runId, frame)) { controller.abort(); return; }
      } catch { if (controller.signal.aborted) return; }
      setLink('reconnecting', '串流中斷，重新連線中…');
    }
  }

  function failed(box) { save(); changed(); settle(box.id, 'failed', box.failed); }

  // 用 outbox 的 client_request_id 送出；網路或 Hermes 暫時不通時重試，伺服器回原本的 run_id
  async function post() {
    const box = state.outbox;
    delete box.failed;
    changed();
    for (let attempt = 0; state.outbox === box; attempt++) {
      if (attempt >= RETRY_MS.length) { box.failed = '送不出去，Hermes 一直沒有回應。'; return failed(box); }
      if (attempt) await wait(RETRY_MS[attempt - 1]);
      try {
        if (!state.conversationId) {
          const res = await api('POST', '/conversations', {});
          if (res.status !== 201) { if (res.status >= 500) continue; box.failed = await errorOf(res); return failed(box); }
          state.conversationId = (await res.json()).id; save();
        }
        const res = await api('POST', `/conversations/${seg(state.conversationId)}/messages`,
          { text: box.text, client_request_id: box.id, context: box.context });
        if (res.status === 202) {
          const { run_id: runId } = await res.json();
          state.outbox = null;
          state.run = { id: runId, request: box.id, context: box.context, cursor: 0, phase: 'waiting', ahead: 0 };
          state.turns.push({ user: box.text, ...(box.analysis && { analysis: box.analysis }) }, { runId, parts: [] });
          save(); changed(); follow(runId); return;
        }
        if (res.status === 404) { state.conversationId = null; continue; } // 對話不見了：開新的，同一個 ID 再送
        if (res.status >= 500) { setLink('reconnecting', `Hermes 暫時連不上（${await errorOf(res)}）`); continue; }
        box.failed = await errorOf(res); return failed(box); // 400、409、413、422：重送也不會過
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
      demo = (await res.json()).mode === 'demo';
      setLink('online', '已連線');
    } catch {
      setLink('offline', '連不上本機 dev server');
    }
  }

  let stopLost = reconcile();

  return {
    get state() { return state; },
    get link() { return link; },
    get demo() { return demo; },
    active,
    // 開頁時：確認連線，接著送還沒送出的訊息或接回進行中的執行
    async start() {
      if (stopLost) { stopLost = false; api('POST', `/runs/${seg(state.run.id)}/stop`, {}).catch(() => {}); }
      await checkLink();
      if (state.outbox && !state.outbox.failed) return post();
      if (active()) return follow(state.run.id); // 接上後會補送
    },
    // 回傳這次請求的 client_request_id；有執行在跑或訊息還沒送出時不收新的，回 null。
    // analysis：唯讀分析（P5-4）{ production?, replica? }。production 是點擊時固定的目標（沒有就是面板的履歷查詢），
    // replica 是送出前的副本狀態，跟著這一回合顯示。重送與重新整理都用同一份上下文
    send(text, analysis = null) {
      if (!text || active() || (state.outbox && !state.outbox.failed)) return null;
      if (state.outbox?.failed) state.turns.push({ user: state.outbox.text, failed: state.outbox.failed,
        ...(state.outbox.analysis && { analysis: state.outbox.analysis }) });
      const context = draftContext(draft());
      state.outbox = analysis
        ? { id: newId(), text, context: { ...context, mode: ANALYSIS, ...(analysis.production && { production: analysis.production }) },
          analysis: { target: analysis.production ?? null, replica: analysis.replica ?? null } }
        : { id: newId(), text, context };
      at('sent', state.outbox.id);
      save(); post();
      return state.outbox.id;
    },
    // 一次請求的結果：還在進行或不認得時回 null（重新整理後，三單連續展示用它補看重整前已經結束的請求）
    outcome(request) {
      if (state.outbox?.id === request) return state.outbox.failed ? { request, phase: 'failed', error: state.outbox.failed } : null;
      if (state.run?.request !== request || active()) return null;
      return { request, phase: state.run.phase, error: state.run.error };
    },
    // 方案可確認：畫面上的改動播完、草稿通過檢查，「確認套用」可以按了。同一個請求只記第一次
    markReady(request) { at('plan_ready', request); save(); },
    async stop() {
      if (!active()) return;
      state.run.phase = 'stopping'; save(); changed();
      try { await api('POST', `/runs/${seg(state.run.id)}/stop`, {}); } catch { /* 串流會帶回 run_done；斷線時重連後再看 */ }
    },
    async setDemo(on) {
      try {
        const res = await api('PUT', '/queue', { mode: on ? 'demo' : 'fifo' });
        if (!res.ok) throw new Error();
        demo = on;
      } catch { /* 維持原本的模式 */ }
      changed();
      return demo;
    },
    async retry() {
      await checkLink();
      if (state.outbox?.failed && link.status === 'online') return post();
    },
    close() { follower?.abort(); },
  };
}
