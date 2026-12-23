// @ts-check
// 生產服務的兩種來源（P8-4）：驅動端（production-driver.js）與畫面經這裡讀寫批次帳，不碰網路或 SQLite 的細節。
//   productionClient：HTTP 打同源的 /production/*（瀏覽器、演練工具），路由在 production-server.js
//   ledgerClient：伺服器推進時直接呼叫批次帳（server/runner.js）
// 驅動端只要最新批次、單批與寫入；歷史清單（list）由要顯示歷史的畫面另取（run-history.js）。
// 兩種回覆同形：成功 { ok: true, ... }，拒絕 { ok: false, code, message? }。HTTP 另帶 status（HTTP 狀態碼），
// 網路斷了回 { ok: false, code: 'offline' }、回的不是 JSON 回 bad_response，都不丟例外。

/** @typedef {import('./contracts/production.js').LedgerApi} LedgerApi */
/** @typedef {LedgerApi & Record<string, (...args: any[]) => Promise<any>>} HttpApi 驅動端要的 LedgerApi，另有畫面與工具用的路由 */

// 寫入要帶控制權編號，所以瀏覽器給的 fetch 是 control.js 包過的
/** @param {{ base?: string, fetch?: typeof fetch }} [options] */
export function productionClient({ base = '/production', fetch: fetchFn = (input, init) => fetch(input, init) } = {}) {
  const call = async (method, path, body) => {
    try {
      const res = await fetchFn(base + path, { method, body: body && JSON.stringify(body),
        headers: body ? { 'content-type': 'application/json' } : {} });
      try { return { status: res.status, ...(await res.json()) }; } catch { return { status: res.status, ok: false, code: 'bad_response' }; }
    } catch (error) {
      return { status: 0, ok: false, code: 'offline', message: error.message };
    }
  };
  return /** @satisfies {HttpApi} */ ({
    live: () => call('GET', '/live'),
    command: (action, body) => call('POST', `/commands/${action}`, body),
    status: run => call('GET', `/status${run ? `?run=${encodeURIComponent(run)}` : ''}`),
    sync: body => call('POST', '/sync', body),
    list: () => call('GET', '/runs'),
    latest: () => call('GET', '/runs/latest'),
    get: id => call('GET', `/runs/${id}`),
    verify: input => call('POST', '/plans/verify', input),
    create: input => call('POST', '/runs', input),
    event: (id, body) => call('POST', `/runs/${id}/events`, body),
    mes: (id, method, body = {}) => call('POST', `/runs/${id}/mes/${method}`, body),
  });
}

// 只有驅動端用到的能力。建批前的核對由 runner 自己問批次帳，所以沒有 verify；伺服器不顯示歷史，所以沒有 list。
// 批次帳丟的例外照樣往外丟
/** @param {import('./contracts/production.js').Ledger} ledger @returns {LedgerApi} */
export const ledgerClient = ledger => ({
  latest: async () => ({ ok: true, id: ledger.latestRunId() }),
  get: async id => { const view = ledger.getRun(id); return view ? { ok: true, ...view } : { ok: false, code: 'not_found' }; },
  create: async input => ledger.createRun(input),
  event: async (id, body) => ledger.appendEvent(id, body),
  mes: async (id, method, body) => ledger.callMes(id, method, body),
});
