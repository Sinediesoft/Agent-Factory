// 契約測試用的假 MES（P3-1）：照 HttpMes 的 REST 骨架開路由，用 MES 自己的欄位名（mes.config.example.json 的對照）
// 收送，背後的規則交給一個 MockMes，所以 HttpMes 跟 MockMes 能跑同一組契約。requests 記下原始請求，供測試看線上的欄位名。
import { once } from 'node:events';
import { createServer } from 'node:http';
import { renameKeys } from '../services/mes/http-mes.js';
import { MockMes } from '../services/mes/mock-mes.js';

const NOT_FOUND = new Set(['not_found', 'unknown_run', 'unknown_revision', 'unknown_operation']);

export async function startFakeMes(t, { token, fields }) {
  const backend = new MockMes({ timeoutMs: Infinity }); // 注入的延遲照樣發生，逾時由 HttpMes 自己判斷
  const ours = Object.fromEntries(Object.entries(fields).map(([a, b]) => [b, a]));
  const requests = [];
  const routes = [
    ['GET', /^\/work-orders\/([^/]+)$/, ([order]) => backend.get_work_order(order)],
    ['GET', /^\/runs\/([^/]+)\/schedules\/(\d+)\/operations\/([^/]+)$/,
      ([run, revision, op]) => backend.get_dispatch(run, Number(revision), op)],
    ['GET', /^\/runs\/([^/]+)\/pieces\/([^/]+)\/genealogy$/, ([run, piece]) => backend.get_genealogy(run, piece)],
    ['POST', /^\/runs\/[^/]+\/schedules$/, (_, body) => backend.publish_schedule(body)],
    ['POST', /^\/track-in$/, (_, body) => backend.track_in(body)],
    ['POST', /^\/track-out$/, (_, body) => backend.track_out(body)],
    ['POST', /^\/exceptions$/, (_, body) => backend.report_exception(body)],
  ];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
    requests.push({ method: req.method, url: req.url, body: raw });
    const send = (status, body) => { if (!res.destroyed) res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body)); };
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { errorCode: 'unauthorized' });
    const route = routes.find(([method, pattern]) => method === req.method && pattern.test(req.url));
    if (!route) return send(404, {});
    const params = route[1].exec(req.url).slice(1).map(decodeURIComponent);
    const { ok, ...result } = await route[2](params, renameKeys(raw, ours));
    send(ok ? 200 : NOT_FOUND.has(result.code) ? 404 : 409, renameKeys(result, fields));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); backend.close(); });
  return { url: `http://127.0.0.1:${server.address().port}`, backend, requests };
}
