// 前端工具執行器（P1-5）：Hermes 的 factory 工具在這裡執行，結果經 /hermes 送回 Mail-Agent 的 ToolRelay。
// 同一個呼叫（runId:callId）只執行一次：結果先存進 storage 再送出，收到收據才標成已送達。
// SSE 重播、重新整理或斷線重連再看到同一個呼叫時，只把存好的結果再送一次。
// P1 只有唯讀的 get_layout，result_revision 一律等於呼叫帶來的草稿版號。
import { layoutSnapshot } from './factory-layout.js';

const BODY_LIMIT = 64 * 1024 - 512; // 送給 /hermes 的 body 上限，留一點給 JSON 外框
const KEY = 'agentFactory.hermes.call.';

const TOOLS = {
  get_layout: scene => {
    const data = layoutSnapshot(scene.layout());
    const count = group => data.modules.filter(m => m.group === group).length;
    const docks = data.emptyDocks.map(d => d.code).join('、') || '無';
    const text = `場上 ${data.modules.length} 個模組：機台 ${count('machine')}、手臂 ${count('robot')}、軌道 ${count('rail')}。`
      + `空停靠位：${docks}。布局問題：${data.issues.join('、') || '無'}。\n完整資料（JSON）：${JSON.stringify(data)}`;
    return { text, data };
  },
};

// 草稿：這次規劃針對的訂單與布局。換單或布局無法還原時換新 ID，每次套用布局版號加一。
// P1 的畫面還沒有訂單，order_id 與 recipe_version 不填（送出 null）；P1-6 的三單測試直接給。
const digest = layout => {
  let h = 0x811c9dc5;
  // 只取布局本身的欄位：剛套用的與重新整理後還原的，物件鍵的順序不同
  const rows = layout.modules.map(r => [r.id, r.type, r.shape ?? null, r.pose.x, r.pose.z, r.pose.turn]);
  const text = JSON.stringify([rows, Object.entries(layout.preferred ?? {}).sort()]);
  for (const ch of text) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193);
  return (h >>> 0).toString(16);
};
export function restoreDraft(saved, layout, newId = () => crypto.randomUUID()) {
  const hash = digest(layout);
  return saved?.digest === hash && typeof saved.id === 'string' && Number.isInteger(saved.revision)
    ? saved : { id: newId(), revision: 0, digest: hash };
}
export const reviseDraft = (draft, layout) => ({ ...draft, revision: draft.revision + 1, digest: digest(layout) });
export const draftContext = draft => ({ order_id: draft.order_id ?? null, recipe_version: draft.recipe_version ?? null,
  draft_id: draft.id, draft_revision: draft.revision });

const sameContext = (a, b) => ['order_id', 'recipe_version', 'draft_id', 'draft_revision'].every(k => a?.[k] === b[k]);

// 這個呼叫為什麼不能執行；null 代表可以。stale、stopped、expired 不回傳結果，changed 回錯誤讓 Hermes 重新規劃。
export function refusal(call, { runId, stopped = false, context, now }) {
  if (call.run_id !== runId) return 'stale';
  if (stopped) return 'stopped';
  if (!(Date.parse(call.expires_at) > now)) return 'expired';
  if (!sameContext(call.context, context)) return 'changed';
  return null;
}

const failure = (call, text) =>
  ({ ok: false, text, context: call.context, result_revision: call.context.draft_revision, data: {} });

function execute(call, scene) {
  const tool = Object.hasOwn(TOOLS, call.name) ? TOOLS[call.name] : null;
  if (!tool) return failure(call, `Agent Factory 沒有 ${call.name} 這個工具。`);
  let out;
  try {
    out = tool(scene, call.arguments ?? {});
  } catch (error) {
    return failure(call, `${call.name} 執行失敗：${error.message}`);
  }
  const body = { ok: true, text: out.text, context: call.context, result_revision: call.context.draft_revision, data: out.data };
  return new TextEncoder().encode(JSON.stringify(body)).length > BODY_LIMIT
    ? failure(call, `${call.name} 的結果超過 64 KB，沒有送出。請改問較小的範圍。`) : body;
}

// storage：sessionStorage 介面。send(runId, callId, body) 回 { status, error }，網路錯誤時丟例外（之後重送）。
// 呼叫紀錄 state：pending（存了，還沒收據）、delivered（收據 accepted）、rejected（409/404，不再送）。
export function createToolRunner({ storage, send }) {
  const inflight = new Map();
  const load = key => { try { return JSON.parse(storage.getItem(KEY + key)); } catch { return null; } };
  const save = (key, record) => { storage.setItem(KEY + key, JSON.stringify(record)); return record; };

  function deliver(runId, callId, record) {
    const key = `${runId}:${callId}`;
    if (record.state !== 'pending') return Promise.resolve(record);
    if (!inflight.has(key)) {
      inflight.set(key, send(runId, callId, record.body)
        .then(reply => save(key, reply.status === 'accepted'
          ? { ...record, state: 'delivered' } : { ...record, state: 'rejected', reason: reply.error || reply.status }))
        .catch(() => record) // 網路斷了：保持 pending，重連時 resend
        .finally(() => inflight.delete(key)));
    }
    return inflight.get(key);
  }

  return {
    // 回 { record, skipped }：record 是存好的結果（可能剛執行，也可能是之前存的），skipped 是沒執行的原因
    handle(call, env, scene) {
      const key = `${call.run_id}:${call.id}`, saved = load(key);
      if (saved) return { record: saved, sent: deliver(call.run_id, call.id, saved) };
      const reason = refusal(call, env);
      if (reason && reason !== 'changed') return { skipped: reason };
      const body = reason === 'changed'
        ? failure(call, `布局在這次規劃開始後改了（草稿版號 ${call.context.draft_revision} → ${env.context.draft_revision}），`
          + '這個呼叫的結果已經不準。請重新規劃，不要沿用之前讀到的布局。')
        : execute(call, scene);
      const record = save(key, { name: call.name, callId: call.id, state: 'pending', body });
      return { record, sent: deliver(call.run_id, call.id, record) };
    },
    // 重連或重新整理後：把這次執行存著、還沒收到收據的結果再送一次。回傳每個呼叫的紀錄（含 callId）
    resend(runId) {
      return Promise.all(keysOf(runId).map(k => {
        const record = load(k.slice(KEY.length));
        return record ? deliver(runId, k.slice(KEY.length + runId.length + 1), record) : null;
      }));
    },
    // 執行結束：之後不會再重播它的呼叫，紀錄可以丟掉
    forget(runId) { for (const k of keysOf(runId)) storage.removeItem(k); },
    record: (runId, callId) => load(`${runId}:${callId}`),
  };

  function keysOf(runId) {
    const prefix = `${KEY}${runId}:`;
    return Array.from({ length: storage.length }, (_, i) => storage.key(i)).filter(k => k?.startsWith(prefix));
  }
}
