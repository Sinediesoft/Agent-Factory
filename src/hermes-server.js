// /hermes/* 中介（P1-4）：瀏覽器只打同源的 /hermes/*，這裡照白名單簽章後轉到 HERMES_FACTORY_URL/factory/*。
// 密鑰只在伺服器端讀，build 不碰，瀏覽器拿不到。簽章格式跟 Mail-Agent 的 sign_request 相同：
// HMAC-SHA256(secret, `${timestamp}.${method}.${target}.` + body)，target 是 /factory 開頭的路徑。
// 不轉 query：/factory 沒有路由用 query，白名單的路徑只有英數、底線與連字號，nginx 正規化後跟簽的一樣。
import { createHmac } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const PREFIX = '/hermes';
const CHECK_MS = 5000; // single：送訊息前查進行中任務的時限
const SEND_MS = 30000; // single：等上游收下訊息的時限。瀏覽器斷線也等完，下一個人才查得到這個任務
const BODY_LIMIT = 64 * 1024; // 跟 Mail-Agent 的 Signed 一樣，剛好 64 KB 可以過
const FORWARD = ['content-type', 'last-event-id']; // 轉給 Hermes 的請求標頭，其他（cookie 等）不轉
const RETURN = ['content-type', 'cache-control']; // 回給瀏覽器的回應標頭

const ROUTES = [
  ['GET', /^\/conversations$/], ['POST', /^\/conversations$/], ['GET', /^\/conversations\/[\w-]+$/],
  ['POST', /^\/conversations\/[\w-]+\/messages$/], ['GET', /^\/runs\/[\w-]+\/events$/],
  ['POST', /^\/runs\/[\w-]+\/stop$/], ['POST', /^\/runs\/[\w-]+\/tool-results\/[\w-]+$/],
  ['GET', /^\/queue$/], ['PUT', /^\/queue$/],
];

export function signRequest(secret, timestamp, method, target, body) {
  const digest = createHmac('sha256', secret).update(`${timestamp}.${method}.${target}.`).update(body).digest('hex');
  return `sha256=${digest}`;
}

// 全站一次只准一個 Factory AI 任務（P7-2）。不自己記狀態，每次送訊息前問上游的對話清單（active_run），
// 所以服務重啟、收據遺失、另一台裝置先送出都查得到。同一個對話交給上游判斷：重送同一個 client_request_id 會拿回原任務，
// 不同的由上游回 409。查詢與送出排隊做，兩個分頁同時送也只有一個過
const MESSAGE = /^\/conversations\/([\w-]+)\/messages$/;
export const BUSY = 'Hermes 正在處理另一個工廠任務，等它結束或停止後再送';
async function otherRun(ask, conversation) {
  const res = await ask('GET', '/conversations');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()).conversations.some(c => c.active_run && c.id !== conversation);
}

// queueControl：能不能切換 Hermes 佇列的展示模式；single：全站一次一個任務。私有服務是 false、true
export function hermesProxy({ url, secret, queueControl = true, single = false }) {
  const allowed = queueControl ? ROUTES : ROUTES.filter(([method]) => method !== 'PUT');
  let sending = Promise.resolve();
  const signed = (method, path, { body = Buffer.alloc(0), headers = {}, signal } = {}) => {
    const target = `/factory${path}`, timestamp = Math.floor(Date.now() / 1000);
    return fetch(new URL(target, url), { method, body: body.length ? body : undefined, signal, redirect: 'manual',
      headers: { ...headers, 'X-Agent-Timestamp': String(timestamp),
        'X-Agent-Signature': signRequest(secret, timestamp, method, target, body) } });
  };
  return async (req, res, next) => {
    const [pathname] = req.url.split('?', 1);
    if (pathname !== PREFIX && !pathname.startsWith(`${PREFIX}/`)) return next();
    const path = pathname.slice(PREFIX.length);
    if (!allowed.some(([method, pattern]) => method === req.method && pattern.test(path))) {
      return reply(res, 404, '不在白名單裡的路徑');
    }
    if (!url || !secret) return reply(res, 503, '未設定 HERMES_FACTORY_URL 或 HERMES_FACTORY_SECRET');
    const body = await readBody(req);
    if (!body) return reply(res, 413, 'body 超過 64 KB');

    const headers = Object.fromEntries(FORWARD.filter(name => req.headers[name]).map(name => [name, req.headers[name]]));
    // 瀏覽器斷線就關掉上游連線，Hermes 還沒回標頭時也一樣。只關這條串流，不替使用者送 stop
    const upstreamClosed = new AbortController();
    res.on('close', () => upstreamClosed.abort());
    const forward = signal => signed(req.method, path, { body, headers, signal });
    let upstream;
    try {
      const message = single && req.method === 'POST' && MESSAGE.exec(path);
      if (message) {
        const turn = sending.then(async () => await otherRun((method, at) =>
          signed(method, at, { signal: AbortSignal.timeout(CHECK_MS) }), message[1]) ? null : forward(AbortSignal.timeout(SEND_MS)));
        sending = turn.catch(() => {});
        upstream = await turn;
        if (!upstream) return reply(res, 409, BUSY);
      } else upstream = await forward(upstreamClosed.signal);
    } catch {
      if (!upstreamClosed.signal.aborted) reply(res, 502, '連不上 Hermes');
      return;
    }
    res.writeHead(upstream.status, Object.fromEntries(RETURN.filter(name => upstream.headers.has(name))
      .map(name => [name, upstream.headers.get(name)])));
    if (!upstream.body) return res.end();
    // SSE 的 id、心跳與順序都在位元組裡，原樣轉送
    await pipeline(Readable.fromWeb(upstream.body), res).catch(() => {});
  };
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > BODY_LIMIT) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function reply(res, status, error) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error }));
}
