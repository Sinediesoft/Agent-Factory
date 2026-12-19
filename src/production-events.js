// 當前批次的生產事件接收端（P1-6 先驗證邊界，P3 接 MES Adapter、P4 接 Vision）。
// 依主企劃 7.4、9.4：事件要屬於當前批次（訂單＋production_run_id）與當前排程版本才推進進度，
// 同一個 event_id 只算一次。前批、舊版與重複的事件回傳原因給呼叫端核對原交易，不改當前進度。
// 這份狀態跟 Hermes 對話無關：Hermes 排隊、斷線或停止都不會碰到它。

const PROGRESS = new Set(['recognition.completed', 'mes.track_in', 'mes.track_out']);

export function createBatchReceiver({ order_id, production_run_id, schedule_revision }) {
  const seen = new Set(), operations = new Map();
  return {
    // 回 'applied' | 'duplicate' | 'other_batch' | 'other_revision'
    receive(event) {
      if (event.order_id !== order_id || event.production_run_id !== production_run_id) return 'other_batch';
      if (event.schedule_revision !== schedule_revision) return 'other_revision';
      if (seen.has(event.event_id)) return 'duplicate';
      seen.add(event.event_id);
      if (PROGRESS.has(event.type)) {
        const done = operations.get(event.operation_id) ?? [];
        operations.set(event.operation_id, [...done, event.type]);
      }
      return 'applied';
    },
    // 每道工序已收到的事件種類，依收到順序
    progress: () => Object.fromEntries(operations),
  };
}
