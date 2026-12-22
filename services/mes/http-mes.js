// HttpMes（P3-1 骨架，主企劃 8.2）：真實 MES 的 REST 實作。規則與結果形狀照 contract.js，
// 網址、憑證與欄位對照來自 mes.config.json（見 adapter.js）。欄位對照把我們的欄位名換成 MES 的，回應再換回來；
// 沒列的欄位原樣送。路徑是骨架固定的，接真實 MES 時照它的 API 改 ROUTES。
//   2xx 成功，但寫入回 202 只算已受理，丟 not_final；其他 4xx 帶 { code } 是業務拒絕；401、403 丟 unauthorized；5xx 與連不上丟 unavailable；超過 timeoutMs 丟 timeout
import { MesError, WRITES, requireFields } from './contract.js';

const path = (...parts) => `/${parts.map(encodeURIComponent).join('/')}`;
const ROUTES = {
  get_work_order: order => ['GET', path('work-orders', order)],
  get_dispatch: (run, revision, operation) => ['GET', path('runs', run, 'schedules', revision, 'operations', operation)],
  get_genealogy: (run, piece) => ['GET', path('runs', run, 'pieces', piece, 'genealogy')],
  publish_schedule: event => ['POST', path('runs', event.production_run_id, 'schedules'), event],
  track_in: event => ['POST', '/track-in', event],
  track_out: event => ['POST', '/track-out', event],
  report_exception: event => ['POST', '/exceptions', event],
};
export const HTTP_ROUTES = ROUTES; // 測試的假 MES 照這張表開路由

export function renameKeys(value, names) {
  if (Array.isArray(value)) return value.map(v => renameKeys(v, names));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [names[k] ?? k, renameKeys(v, names)]));
}

export class HttpMes {
  #baseUrl; #token; #outbound; #inbound; #timeoutMs; #fetch;

  // fields：{ 我們的欄位: MES 的欄位 }
  constructor({ baseUrl, token, fields = {}, timeoutMs = 3000, fetch = globalThis.fetch }) {
    this.#baseUrl = baseUrl.replace(/\/$/, '');
    this.#token = token;
    this.#outbound = fields;
    this.#inbound = Object.fromEntries(Object.entries(fields).map(([ours, theirs]) => [theirs, ours]));
    this.#timeoutMs = timeoutMs;
    this.#fetch = fetch;
    for (const method of Object.keys(ROUTES)) this[method] = (...args) => this.#call(method, ...args);
  }

  close() {}

  async #call(method, ...args) {
    if (WRITES.includes(method)) requireFields(method, args[0]);
    const [verb, route, body] = ROUTES[method](...args);
    let response;
    try {
      response = await this.#fetch(`${this.#baseUrl}${route}`, {
        method: verb, signal: AbortSignal.timeout(this.#timeoutMs),
        headers: { authorization: `Bearer ${this.#token}`, ...(body && { 'content-type': 'application/json' }) },
        body: body && JSON.stringify(renameKeys(body, this.#outbound)),
      });
    } catch (error) {
      if (error.name === 'TimeoutError') throw new MesError('timeout', `MES 超過 ${this.#timeoutMs} 毫秒沒有回應`);
      throw new MesError('unavailable', `連不上 MES：${error.message}`);
    }
    if (response.status === 401 || response.status === 403) throw new MesError('unauthorized', `MES 拒絕憑證（${response.status}）`);
    if (response.status >= 500) throw new MesError('unavailable', `MES 回 ${response.status}`);
    if (response.status === 202 && WRITES.includes(method)) throw new MesError('not_final', 'MES 已受理，還沒有最終回執');
    let payload;
    try {
      payload = renameKeys(await response.json(), this.#inbound);
    } catch (error) {
      throw new MesError(error.name === 'TimeoutError' ? 'timeout' : 'unavailable', `MES 回應讀不完：${error.message}`);
    }
    if (response.ok) return { ...payload, ok: true };
    if (typeof payload?.code !== 'string') throw new MesError('unavailable', `MES 回 ${response.status} 但沒有拒絕代碼`);
    return { ...payload, ok: false };
  }
}
