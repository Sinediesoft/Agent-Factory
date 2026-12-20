// 前端工具執行器（P1-5）：Hermes 的 factory 工具在這裡執行，結果經 /hermes 送回 Mail-Agent 的 ToolRelay。
// 同一個呼叫（runId:callId）只執行一次：結果先存進 storage 再送出，收到收據才標成已送達。
// SSE 重播、重新整理或斷線重連再看到同一個呼叫時，只把存好的結果再送一次。
// 工具本身在 agent-tools.js（P2-4）。寫入工具成功時 result_revision 是草稿版號加一，結果存好之後才寫回草稿，
// 所以重播只送存好的結果，不會再寫一次；唯讀或失敗的呼叫 result_revision 等於呼叫帶來的版號。
import { ORDERS } from './config.js';
import { runTool } from './agent-tools.js';

// 唯讀分析（P5-4）：工作在 Agent 綁定這個模式，只准下面四個履歷查詢，由 Agent 讀副本執行，不經前端。
// 前端收到這四個（任何模式）只畫卡片等 tool_result；分析工作的其他呼叫前端也不執行
export const ANALYSIS = 'production_analysis';
export const QUERY_TOOLS = new Set(['list_production_runs', 'get_workpiece_trace', 'list_exceptions', 'get_station_status']);

const BODY_LIMIT = 64 * 1024 - 512; // 送給 /hermes 的 body 上限，留一點給 JSON 外框
const KEY = 'agentFactory.hermes.call.';

// 草稿（plan-state.js 的 Draft）：這次規劃針對的訂單與布局。換單或捨棄換新 ID，每次改動版號加一。
export const draftContext = draft => ({ order_id: draft.orderId, recipe_version: ORDERS[draft.orderId].recipe.version,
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

// 回 { body, change, comparison }：change 只在寫入工具成功時有，存好結果後才交給 scene.commit；
// comparison 是 compare_options 給方案表的試算，結果送得出去才交給 scene.compared
function execute(call, scene) {
  let out;
  try {
    out = runTool(call.name, scene.draft(), call.arguments ?? {});
  } catch (error) {
    return { body: failure(call, `${call.name} 執行失敗：${error.message}`) };
  }
  if (!out.ok) return { body: { ...failure(call, out.text), data: out.data } };
  const revision = call.context.draft_revision + (out.change ? 1 : 0);
  const body = { ok: true, text: out.text, context: call.context, result_revision: revision, data: out.data };
  return new TextEncoder().encode(JSON.stringify(body)).length > BODY_LIMIT
    ? { body: failure(call, `${call.name} 的結果超過 64 KB，沒有送出${out.change ? '，也沒有寫入草稿' : ''}。請改問較小的範圍。`) }
    : { body, change: out.change, comparison: out.comparison };
}

// scene：{ draft()：目前的草稿, commit(change)：editDraft 寫回草稿並重畫, compared?(comparison)：方案表顯示試算 }。storage：sessionStorage 介面。send(runId, callId, body) 回 { status, error }，網路錯誤時丟例外（之後重送）。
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
      const { body, change, comparison } = reason === 'changed'
        ? { body: failure(call, `布局在這次規劃開始後改了（草稿版號 ${call.context.draft_revision} → ${env.context.draft_revision}），`
          + '這個呼叫的結果已經不準。請重新規劃，不要沿用之前讀到的布局。') }
        : execute(call, scene);
      const record = save(key, { name: call.name, callId: call.id, state: 'pending', body });
      if (change) scene.commit(change);
      if (comparison) scene.compared?.(comparison);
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
