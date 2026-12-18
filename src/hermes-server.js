// Vite dev 中介（P1-4）：瀏覽器只打本機 /hermes/*，這裡照白名單簽章後轉到 HERMES_FACTORY_URL/factory/*。
// 密鑰只在 dev server 讀，build 不碰，瀏覽器拿不到。簽章格式跟 Mail-Agent 的 sign_request 相同：
// HMAC-SHA256(secret, `${timestamp}.${method}.${target}.` + body)，target 是 /factory 開頭的路徑。
// 不轉 query：/factory 沒有路由用 query，白名單的路徑只有英數、底線與連字號，nginx 正規化後跟簽的一樣。
import { createHmac } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { loadEnv } from 'vite';

const PREFIX = '/hermes';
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

export function hermesProxy({ url, secret }) {
  return async (req, res, next) => {
    const [pathname] = req.url.split('?', 1);
    if (pathname !== PREFIX && !pathname.startsWith(`${PREFIX}/`)) return next();
    const path = pathname.slice(PREFIX.length);
    if (!ROUTES.some(([method, pattern]) => method === req.method && pattern.test(path))) {
      return reply(res, 404, '不在白名單裡的路徑');
    }
    if (!url || !secret) return reply(res, 503, '未設定 HERMES_FACTORY_URL 或 HERMES_FACTORY_SECRET');
    const body = await readBody(req);
    if (!body) return reply(res, 413, 'body 超過 64 KB');

    const target = `/factory${path}`;
    const timestamp = Math.floor(Date.now() / 1000);
    const headers = Object.fromEntries(FORWARD.filter(name => req.headers[name]).map(name => [name, req.headers[name]]));
    // 瀏覽器斷線就關掉上游連線，Hermes 還沒回標頭時也一樣。只關這條串流，不替使用者送 stop
    const upstreamClosed = new AbortController();
    res.on('close', () => upstreamClosed.abort());
    let upstream;
    try {
      upstream = await fetch(new URL(target, url), {
        method: req.method, body: body.length ? body : undefined, signal: upstreamClosed.signal,
        headers: { ...headers, 'X-Agent-Timestamp': String(timestamp),
          'X-Agent-Signature': signRequest(secret, timestamp, req.method, target, body) },
      });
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

export function hermesServerPlugin() {
  return { name: 'agent-factory-hermes', configureServer(server) {
    const env = loadEnv(server.config.mode, server.config.envDir, 'HERMES_FACTORY_');
    server.middlewares.use(hermesProxy({ url: env.HERMES_FACTORY_URL, secret: env.HERMES_FACTORY_SECRET }));
  } };
}
