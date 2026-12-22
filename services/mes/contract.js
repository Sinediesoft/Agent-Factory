// MES 契約（P3-1，主企劃 8.1；CR-05）。MockMes 與 HttpMes 都照這裡：
//
// 方法：get_work_order(order_id)、get_dispatch(production_run_id, schedule_revision, operation_id)、
//   get_genealogy(production_run_id, piece) 是讀取；publish_schedule、track_in、track_out、report_exception
//   是寫入，收一個事件物件，必帶 event_id。
// 結果：成功回 { ok: true, ... }；寫入成功回 { ok: true, event_id, transaction_id }。
//   業務上拒絕回 { ok: false, code }（REJECTIONS）。結果未知（逾時、連不上、只回已受理）丟 MesError，呼叫端要用原 event_id 核對。
//   寫入的最終回執一定有相同的 event_id 與 transaction_id。缺一個就不算確認（finalReceipt），用原 event_id 再送一次核對。
// 寫入順序：
//   1. 先查 event_id。已存在且業務欄位相同，回原結果並加 replayed: true；業務欄位不同回 conflict。
//      業務欄位見 BUSINESS_FIELDS，不含 occurred_at 這類每次重試都會變的傳輸欄位。
//   2. 新 ID 才檢查批次、排程版本、工序順序與站點。舊版已執行的交易在第 1 步就回原結果，只供核對，
//      不代表可以推進新版；沒執行過的舊版寫入回 stale_revision。
//   3. 並發送同一個 event_id，MES 只留一筆實績，兩邊拿到同一個 transaction_id。

export const REJECTIONS = Object.freeze({
  conflict: '同一個 event_id 的業務內容不同',
  not_found: '沒有這張工單',
  unknown_run: '這個批次還沒發布派工',
  unknown_revision: '排程版本還沒發布',
  stale_revision: '排程版本不是這批的最新版',
  unknown_operation: '最新版派工沒有這道工序',
  wrong_piece: '工件跟派工不符',
  wrong_station: '站點跟派工不符',
  previous_open: '同一件的前一道工序還沒出站',
  already_tracked_in: '這道工序已由另一筆交易進站',
  not_tracked_in: '還沒進站不能出站',
  already_tracked_out: '這道工序已由另一筆交易出站',
  schedule_rejected: 'MES 不接受這一版派工',
});

// 結果未知：timeout 單次逾時、unavailable 連不上或 MES 內部錯誤、unauthorized 憑證被拒、
//   not_final 已受理但還沒有最終回執，或回執對不上這一筆
export class MesError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MesError';
    this.code = code;
  }
}

const OPERATION = ['production_run_id', 'order_id', 'schedule_revision', 'operation_id', 'piece', 'station', 'sim_tick'];
export const BUSINESS_FIELDS = Object.freeze({
  publish_schedule: ['production_run_id', 'order_id', 'schedule_revision', 'operations'],
  track_in: [...OPERATION, 'recognition'],
  track_out: OPERATION,
  report_exception: [...OPERATION, 'result', 'reason'],
});
const OPTIONAL = new Set(['reason']);
export const WRITES = Object.keys(BUSINESS_FIELDS);

// 寫入事件的邊界檢查：缺欄位是呼叫端的錯，直接丟出，不當成 MES 的拒絕
export function requireFields(method, event) {
  const missing = ['event_id', ...BUSINESS_FIELDS[method]].filter(f => !OPTIONAL.has(f) && event?.[f] == null);
  if (missing.length) throw new TypeError(`${method} 缺少欄位：${missing.join('、')}`);
}

// 寫入成功的回覆要是這一筆的最終回執，不是就當成結果未知。批次帳在結清交易前呼叫，所有 Adapter 都過這一關
export function finalReceipt(event, result) {
  if (!result.ok) return result;
  if (typeof result.transaction_id !== 'string' || !result.transaction_id) throw new MesError('not_final', 'MES 回執沒有交易 ID');
  if (result.event_id !== event.event_id) throw new MesError('not_final', 'MES 回執的 event_id 不是這一筆');
  return result;
}

// 業務內容的指紋：方法加上業務欄位，鍵排序後序列化
export function businessKey(method, event) {
  const picked = Object.fromEntries(BUSINESS_FIELDS[method].map(f => [f, event[f] ?? null]));
  return JSON.stringify([method, sorted(picked)]);
}
const sorted = value => Array.isArray(value) ? value.map(sorted)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k => [k, sorted(value[k])]))
  : value;
