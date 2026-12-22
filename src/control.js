// 這個分頁的控制權（P7-3）。規則在 services/production/control.js：同時只有一個分頁能寫入，寫入都帶編號。
//   start()  開頁時：沒有人握著就取得，否則唯讀
//   take()   使用者按「接手控制」：對方的編號馬上失效
//   fetch    給批次、Vision、Hermes 用的 fetch：寫入帶編號。逾期而且沒有人接手時重新取得，原請求沒有執行過，再送一次
// 編號被別人的取代就轉唯讀，不自動搶回，也不重送。
const HEADER = 'x-control-epoch';
const HOLDER_KEY = 'agentFactory.tab.v1';
export const RENEW_MS = 10000;

// 分頁代號存在 sessionStorage，重新載入還是同一個分頁。複製分頁會連代號一起複製，用 Web Locks 分辨：
// 代號有人占著就換新的。重新載入時舊頁面可能還沒放開，所以等一下再判斷
export async function tabHolder({ storage = sessionStorage, locks = navigator.locks, waitMs = 500, newId = () => crypto.randomUUID() } = {}) {
  const claim = id => new Promise(resolve => {
    if (!locks) return resolve(true);
    locks.request(`${HOLDER_KEY}:${id}`, { signal: AbortSignal.timeout(waitMs) }, () => { resolve(true); return new Promise(() => {}); })
      .catch(() => resolve(false));
  });
  let id = null;
  try { id = storage.getItem(HOLDER_KEY); } catch { /* 不能存就每次都是新分頁 */ }
  if (!id || !await claim(id)) { id = newId(); await claim(id); }
  try { storage.setItem(HOLDER_KEY, id); } catch { /* 同上 */ }
  return id;
}

export function createControl({ holder, base = '/production', fetch: fetchFn = (...args) => fetch(...args), renewMs = RENEW_MS, onChange = () => {} }) {
  let mine = null;     // 握有的 { epoch, … }，唯讀是 null
  let current = null;  // 伺服器最後說誰握著
  let acquiring = null;
  const listeners = new Set([onChange]);

  function set(next, seen) {
    const flipped = Boolean(next) !== Boolean(mine), moved = seen?.epoch !== current?.epoch;
    mine = next; current = seen;
    if (flipped || moved) for (const fn of listeners) fn({ held: Boolean(mine), flipped });
  }
  async function post(path, body) {
    try {
      const res = await fetchFn(base + path, { method: 'POST', body: JSON.stringify(body),
        headers: { 'content-type': 'application/json', ...(mine && { [HEADER]: String(mine.epoch) }) } });
      return await res.json();
    } catch (error) { return { ok: false, code: 'offline', message: error.message }; }
  }
  // 同時只送一次；回 true 代表現在握有控制權
  function acquire(take = false) {
    return acquiring ??= post('/control', { holder, take }).then(reply => {
      if (reply.ok) set(reply.control, reply.control);
      else if (reply.code === 'control_held') set(null, reply.control);
      return reply.ok;
    }).finally(() => { acquiring = null; });
  }
  // 編號不能用了：逾期就重新取得（別人已經握著會失敗），被取代就轉唯讀
  async function recover(reply) {
    if (reply.code === 'control_expired') return acquire();
    if (reply.code === 'control_lost') set(null, reply.control ?? null);
    return false;
  }
  async function renew() {
    if (!mine) return;
    const reply = await post('/control/renew', {});
    if (reply.ok) set(reply.control, reply.control); else await recover(reply);
  }

  return {
    get held() { return Boolean(mine); },
    get current() { return current; },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    // 開頁時續租的計時器一起開；切回前景馬上續租，背景分頁的計時器會被瀏覽器放慢
    async start() {
      const ok = await acquire();
      const timer = setInterval(renew, renewMs);
      timer.unref?.();
      globalThis.document?.addEventListener('visibilitychange', () => { if (!document.hidden) renew(); });
      return ok;
    },
    renew,
    take: () => acquire(true),
    // 輪詢看到的控制權：換人了就更新畫面。自己握著時以寫入與續租的回覆為準，避免晚到的輪詢蓋掉剛取得的編號
    observe(seen) {
      if (!mine) set(null, seen);
      else if (seen && seen.epoch > mine.epoch) set(null, seen);
    },
    async fetch(url, init = {}) {
      if (!init.method || init.method === 'GET') return fetchFn(url, init);
      const send = () => fetchFn(url, { ...init, headers: { ...init.headers, ...(mine && { [HEADER]: String(mine.epoch) }) } });
      const res = await send();
      if (res.status !== 409) return res;
      const reply = await res.clone().json().catch(() => ({}));
      if (reply.code !== 'control_expired' && reply.code !== 'control_lost') return res;
      return await recover(reply) ? send() : res;
    },
  };
}
