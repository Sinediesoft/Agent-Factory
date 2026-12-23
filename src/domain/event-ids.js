// @ts-check
// P8-1A。沿用已入帳的 ID，重播、重送和取回截圖都要逐字相同。

/**
 * @param {string} runId
 * @param {string} operationId
 * @param {number} attempt
 */
export const recognitionId = (runId, operationId, attempt) => `${runId}:${operationId}:recognition:${attempt}`;

/**
 * 改排後仍要認得原工序的進出站交易。
 * @param {string} runId
 * @param {string} operationId
 * @param {'track_in' | 'track_out'} method
 */
export const trackingId = (runId, operationId, method) => `${runId}:${operationId}:${method}`;

/**
 * 每一版派工分開確認。
 * @param {string} runId
 * @param {number} revision
 */
export const scheduleId = (runId, revision) => `${runId}:schedule:${revision}`;

/**
 * @param {string} runId
 * @param {string} type
 * @param {number} seq
 */
export const sequenceId = (runId, type, seq) => `${runId}:${type}:${seq}`;

/**
 * 待確認交易只從舊 ID 還原重試所需的欄位，請求內容由帳本提供。
 * @param {string} runId
 * @param {{event_id: string, method: string}} transaction
 */
export function retryBody(runId, transaction) {
  const key = transaction.event_id.slice(runId.length + 1);
  if (transaction.method === 'publish_schedule') return { revision: Number(key.split(':').at(-1)) };
  return { operation_id: key.replace(/:track_(in|out)$/, '') };
}
