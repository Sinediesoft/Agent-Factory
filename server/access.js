// 誰能進來（P7-2）。Node 只聽 loopback，外面的請求都由同一個網路命名空間的 Tailscale Serve 轉進來，
// Serve 會拿掉用戶端自己帶的 Tailscale-User-* 再填上登入帳號；沒有帳號的（標籤節點、Funnel）一律拒絕。
//   'operator'  網域相符、帳號在名單裡；寫入還要同源的 Origin
//   'local'     容器自己：健康檢查與取像瀏覽器。只能讀靜態檔與 /health，碰不到 API
const LOCAL = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;
const READ = new Set(['GET', 'HEAD']);

// 回 { as } 或 { status, code, message }
export function admit(req, { host, operators }) {
  const from = (req.headers.host ?? '').toLowerCase(), user = req.headers['tailscale-user-login'];
  if (LOCAL.test(from) && user === undefined) {
    const path = req.url.split('?', 1)[0];
    if (READ.has(req.method) && !/^\/(hermes|production|vision)(\/|$)/.test(path)) return { as: 'local' };
    return { status: 403, code: 'forbidden', message: '本機只能讀靜態檔與健康檢查' };
  }
  if (from !== host) return { status: 421, code: 'wrong_host', message: '網域不符' };
  if (!operators.includes(user?.toLowerCase())) return { status: 403, code: 'forbidden', message: '這個帳號沒有操作權限' };
  if (!READ.has(req.method) && req.headers.origin !== `https://${host}`)
    return { status: 403, code: 'cross_origin', message: '寫入只收同源的請求' };
  return { as: 'operator' };
}
