import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { hermesProxy, signRequest } from '../src/hermes-server.js';

const SECRET = 'factory-test-secret';

async function listen(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

// 假的 Mail-Agent：記下收到的每個請求，再交給 respond 回應
async function fakeHermes(t, respond = (req, res) => res.end('{}')) {
  const seen = [];
  const url = await listen(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
    respond(req, res);
  });
  return { url, seen };
}

// 本機 dev server：不屬於 /hermes 的請求交給 next，這裡回 418 代表「交給 Vite 了」
async function devServer(t, options) {
  const handler = hermesProxy(options);
  return listen(t, (req, res) => handler(req, res, () => { res.statusCode = 418; res.end(); }));
}

// 路徑原樣送出，不經 URL 正規化，才能送 .. 與 %2e%2e
function rawStatus(base, method, path) {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    request({ hostname, port, method, path }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); })
      .on('error', reject).end();
  });
}

function expectedSignature(timestamp, method, target, body) {
  return `sha256=${createHmac('sha256', SECRET).update(`${timestamp}.${method}.${target}.`).update(body).digest('hex')}`;
}

test('signs a request exactly like Mail-Agent sign_request', () => {
  // Mail-Agent P1-2 用 Python sign_request 算出的固定向量
  const body = Buffer.from('{"text":"場上有幾台"}');
  assert.equal(signRequest(SECRET, 1766000000, 'POST', '/factory/conversations/c1/messages?x=1', body),
    'sha256=b65db0e6b6fa6ac1bafc3bb90a4db8f8542003d53fd638e48a34e39a47226f58');
});

test('forwards a whitelisted request to /factory, signed, with only the allowed headers', async t => {
  const hermes = await fakeHermes(t, (req, res) => {
    res.writeHead(202, { 'content-type': 'application/json', 'set-cookie': 'upstream=1' });
    res.end('{"run_id":"r1"}');
  });
  const base = await devServer(t, { url: hermes.url, secret: SECRET });
  const body = JSON.stringify({ text: '場上有幾台', client_request_id: 'q1',
    context: { order_id: null, recipe_version: null, draft_id: 'd1', draft_revision: 0 } });
  const response = await fetch(`${base}/hermes/conversations/c1/messages`, { method: 'POST', body,
    headers: { 'content-type': 'application/json', cookie: 'session=secret', authorization: 'Bearer x' } });

  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { run_id: 'r1' });
  assert.equal(response.headers.get('set-cookie'), null);
  const [seen] = hermes.seen;
  assert.equal(`${seen.method} ${seen.url}`, 'POST /factory/conversations/c1/messages');
  assert.equal(seen.body.toString(), body);
  assert.equal(seen.headers['content-type'], 'application/json');
  assert.equal(seen.headers.cookie, undefined);
  assert.equal(seen.headers.authorization, undefined);
  const timestamp = Number(seen.headers['x-agent-timestamp']);
  assert.ok(Math.abs(Date.now() / 1000 - timestamp) < 5);
  assert.equal(seen.headers['x-agent-signature'],
    expectedSignature(timestamp, 'POST', '/factory/conversations/c1/messages', Buffer.from(body)));
});

test('drops the query and signs a GET over an empty body', async t => {
  const hermes = await fakeHermes(t, (req, res) => res.end('{"mode":"fifo"}'));
  const base = await devServer(t, { url: hermes.url, secret: SECRET });
  const response = await fetch(`${base}/hermes/queue?mode=demo`);

  assert.deepEqual(await response.json(), { mode: 'fifo' });
  const [seen] = hermes.seen;
  assert.equal(`${seen.method} ${seen.url}`, 'GET /factory/queue');
  assert.equal(seen.headers['x-agent-signature'],
    expectedSignature(seen.headers['x-agent-timestamp'], 'GET', '/factory/queue', Buffer.alloc(0)));
});

test('answers 404 outside the whitelist and leaves other paths to Vite', async t => {
  const hermes = await fakeHermes(t);
  const base = await devServer(t, { url: hermes.url, secret: SECRET });
  const refused = [['GET', '/hermes'], ['GET', '/hermes/api/models'], ['DELETE', '/hermes/conversations/c1'],
    ['GET', '/hermes/conversations/c1/'], ['GET', '/hermes/conversations/..'],
    ['GET', '/hermes/conversations/%2e%2e'], ['GET', '/hermes/runs/r1/../../api/models'],
    ['POST', '/hermes/queue']];
  for (const [method, path] of refused) assert.equal(await rawStatus(base, method, path), 404, `${method} ${path}`);
  assert.equal(await rawStatus(base, 'GET', '/index.html'), 418);
  assert.equal(await rawStatus(base, 'GET', '/hermesx/queue'), 418);
  assert.deepEqual(hermes.seen, []);
});

test('answers 503 until the URL and secret are set', async t => {
  for (const options of [{ url: 'http://127.0.0.1:9' }, { secret: SECRET }]) {
    const base = await devServer(t, options);
    const response = await fetch(`${base}/hermes/queue`);
    assert.equal(response.status, 503);
  }
});

test('answers 413 above 64 KB without forwarding, and forwards exactly 64 KB', async t => {
  const hermes = await fakeHermes(t);
  const base = await devServer(t, { url: hermes.url, secret: SECRET });
  const put = size => fetch(`${base}/hermes/queue`, { method: 'PUT', body: 'x'.repeat(size) });

  assert.equal((await put(64 * 1024 + 1)).status, 413);
  assert.deepEqual(hermes.seen, []);
  assert.equal((await put(64 * 1024)).status, 200);
  assert.equal(hermes.seen[0].body.length, 64 * 1024);
});

test('answers 502 when Hermes is unreachable', async t => {
  const base = await devServer(t, { url: 'http://127.0.0.1:9', secret: SECRET });
  assert.equal((await fetch(`${base}/hermes/queue`)).status, 502);
});

test('streams SSE as it arrives with Last-Event-ID, and only closes upstream when the browser leaves',
  { timeout: 5000 }, async t => {
    let upstreamClosed;
    const closed = new Promise(resolve => { upstreamClosed = resolve; });
    const hermes = await fakeHermes(t, (req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform' });
      res.write(': connected\n\nid: 4\nevent: step\ndata: {"n":4}\n\n'); // 不結束，跟執行中的串流一樣
      res.on('close', upstreamClosed);
    });
    const base = await devServer(t, { url: hermes.url, secret: SECRET });
    const browser = new AbortController();
    const response = await fetch(`${base}/hermes/runs/r1/events`,
      { headers: { 'Last-Event-ID': '3' }, signal: browser.signal });

    assert.equal(response.headers.get('content-type'), 'text/event-stream');
    assert.equal(response.headers.get('cache-control'), 'no-cache, no-transform');
    const reader = response.body.getReader();
    let text = '';
    while (!text.includes('data: {"n":4}\n\n')) text += Buffer.from((await reader.read()).value).toString();
    assert.equal(text, ': connected\n\nid: 4\nevent: step\ndata: {"n":4}\n\n');
    assert.equal(hermes.seen[0].headers['last-event-id'], '3');

    browser.abort();
    await closed;
    assert.deepEqual(hermes.seen.map(seen => `${seen.method} ${seen.url}`), ['GET /factory/runs/r1/events']);
  });

test('closes upstream when the browser leaves before Hermes answers', { timeout: 5000 }, async t => {
  let arrived, upstreamClosed;
  const reached = new Promise(resolve => { arrived = resolve; });
  const closed = new Promise(resolve => { upstreamClosed = resolve; });
  const hermes = await fakeHermes(t, (req, res) => {
    res.on('close', upstreamClosed);
    arrived();
    setTimeout(() => res.writeHead(200, { 'content-type': 'text/event-stream' }).write(': connected\n\n'), 300);
  });
  const base = await devServer(t, { url: hermes.url, secret: SECRET });
  const browser = new AbortController();
  const pending = fetch(`${base}/hermes/runs/r1/events`, { signal: browser.signal }).catch(() => {});

  await reached;
  browser.abort();
  await Promise.all([closed, pending]);
  assert.equal(hermes.seen.length, 1);
});
