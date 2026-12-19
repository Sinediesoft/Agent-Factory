// 規劃計時（P1-6）：在瀏覽器用單調時鐘記下時間點，依請求（client_request_id）與工具呼叫 ID 關聯。
// 每個時間點只記第一次：SSE 重播、斷線重連、補送結果都不會把計時歸零或往後推。
// P1 只有規劃這一段；P2-8 接上「方案可確認」，前批完成到新批可生產的換線計時在 changeover.js。

// sent 送出 → queued 排隊 → started 開始執行 → tool_received / tool_returned 每個工具 → run_done Hermes 答完
// → plan_ready 方案可確認（畫面標的：改動動畫播完、草稿通過檢查、「確認套用」可以按的那一刻）
export function mark(timeline, point, request, at, call = null) {
  if (!timeline.some(m => m.point === point && m.request === request && m.call === call)) timeline.push({ point, request, call, at });
}

// 一次規劃的耗時（毫秒），從送出算起；還沒發生的是 null。
// queued 是排隊等了多久（開始執行前），tools 是每個工具從收到到送達的往返，done 是 Hermes 答完，plan 是方案可確認。
export function planTimes(timeline, request) {
  const own = timeline.filter(m => m.request === request);
  const at = (point, call = null) => own.find(m => m.point === point && m.call === call)?.at ?? null;
  const since = (from, to) => (from === null || to === null ? null : to - from);
  const sent = at('sent');
  const calls = [...new Set(own.filter(m => m.call !== null).map(m => m.call))];
  return {
    start: since(sent, at('started')),
    queued: since(at('queued'), at('started')),
    tools: calls.map(call => ({ call, received: since(sent, at('tool_received', call)),
      round: since(at('tool_received', call), at('tool_returned', call)) })),
    done: since(sent, at('run_done')),
    plan: since(sent, at('plan_ready')),
  };
}
