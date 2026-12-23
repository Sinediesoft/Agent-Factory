// 私有服務（P7-2）：起真的 server/index.js，用原始 HTTP 送 Serve 會帶的標頭；上游是會記錄任務的假 Mail-Agent。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readConfig } from '../server/config.js';
import { startFactory } from '../server/index.js';
import { BUSY } from '../src/hermes-server.js';
import { presetScenario } from '../src/scenario-readings.js';
import { input, ledgerDisk } from './production-harness.js';

const HOST = 'factory.example.ts.net', USER = 'operator@example.com', SECRET = 'private-test-secret';
const OPERATOR = { host: HOST, 'tailscale-user-login': USER, origin: `https://${HOST}` };
const quiet = { info() {}, warn() {}, error() {} };

// 假 Mail-Agent：一個對話同時一個任務，同一個 client_request_id 回原任務（跟 routes.py 的 Once 一樣）
async function fakeHermes(t) {
  const conversations = new Map(), seen = [], state = { delay: 0 };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null, path = req.url.replace('/factory', '');
    seen.push(`${req.method} ${path}`);
    const send = (status, payload) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(payload)); };
    if (!req.headers['x-agent-signature']) return send(401, { error: 'unsigned' });
    if (path === '/conversations/moved') return res.writeHead(302, { location: 'http://127.0.0.1:1/' }).end();
    if (path === '/conversations') return send(200, { conversations: [...conversations].map(([id, c]) => ({ id, active_run: c.run })) });
    if (path === '/queue') return send(200, { mode: 'fifo' });
    const id = /^\/conversations\/([\w-]+)\/messages$/.exec(path)?.[1];
    if (id) {
      const c = conversations.get(id) ?? conversations.set(id, { run: null, requests: new Map() }).get(id);
      if (c.requests.has(body.client_request_id)) return send(202, { run_id: c.requests.get(body.client_request_id) });
      if (c.run) return send(409, { error: 'conversation busy' });
      await new Promise(r => setTimeout(r, state.delay));
      c.run = `run-${id}-${c.requests.size + 1}`;
      c.requests.set(body.client_request_id, c.run);
      return send(202, { run_id: c.run });
    }
    if (path.endsWith('/events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(`id: 1\nevent: text\ndata: {"after":"${req.headers['last-event-id'] ?? ''}"}\n\n`); return; }
    send(200, { ok: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}`, conversations, seen, state };
}

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'factory-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'dist', 'assets'), { recursive: true });
  writeFileSync(join(dir, 'dist', 'index.html'), '<!doctype html><title>factory</title>');
  writeFileSync(join(dir, 'dist', 'assets', 'app-1.js'), 'export {}');
  writeFileSync(join(dir, 'dist', '.env'), 'NO');
  writeFileSync(join(dir, 'secret'), `${SECRET}\n`);
  return dir;
}
const envOf = (dir, extra = {}) => ({ FACTORY_HOST: HOST, FACTORY_OPERATORS: USER, FACTORY_DATA: join(dir, 'data'),
  FACTORY_DIST: join(dir, 'dist'), PORT: '0', ...extra });

// 路徑原樣送出，才能送 .. 與 %2e%2e
function sender(url) {
  const { port } = new URL(url);
  return (method, path, { headers = OPERATOR, body } = {}) => new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.isBuffer(body) || typeof body === 'string' ? body : JSON.stringify(body);
    const req = request({ hostname: '127.0.0.1', port, method, path, headers: { ...headers, ...(payload && { 'content-length': Buffer.byteLength(payload) }) } }, async res => {
      const chunks = [];
      try { for await (const c of res) chunks.push(c); } catch { /* 對方切斷 */ }
      const text = Buffer.concat(chunks).toString();
      let json = null;
      try { json = JSON.parse(text); } catch { /* 靜態檔 */ }
      resolve({ status: res.statusCode, headers: res.headers, text, json });
    });
    req.on('error', reject);
    req.end(payload);
  });
}
async function start(t, dir, extra) {
  const factory = await startFactory(readConfig(envOf(dir, extra)), { log: quiet });
  t.after(() => factory.close());
  await factory.vision.vision;
  return { factory, send: await controlled(sender(factory.url)) };
}
// 取得控制權，之後沒有另外指定標頭的請求都帶編號
async function controlled(send) {
  const { json } = await send('POST', '/production/control', { body: { holder: 'test-tab' } });
  const headers = { ...OPERATOR, 'x-control-epoch': String(json.control.epoch) };
  return (method, path, options = {}) => send(method, path, { headers, ...options });
}

test('refuses to start on an unsafe configuration, naming every problem but no secret', t => {
  const dir = workspace(t), bad = extra => { try { readConfig(envOf(dir, extra)); return ''; } catch (e) { return e.message; } };
  assert.equal(bad({}), '');
  assert.match(bad({ MES_ADAPTER: 'http' }), /MES_ADAPTER/);
  assert.match(bad({ FACTORY_HOST: '', FACTORY_OPERATORS: ' , ' }), /FACTORY_HOST.*FACTORY_OPERATORS/);
  assert.match(bad({ HERMES_FACTORY_URL: 'https://agent.example' }), /要一起設/);
  const secret = join(dir, 'secret');
  assert.match(bad({ HERMES_FACTORY_URL: 'http://agent.example', HERMES_FACTORY_SECRET_FILE: secret }), /https/);
  assert.match(bad({ HERMES_FACTORY_URL: 'https://agent.example/api', HERMES_FACTORY_SECRET_FILE: secret }), /沒有路徑/);
  assert.match(bad({ FACTORY_CAPTURE_CDP: 'http://10.0.0.2:9222' }), /FACTORY_CAPTURE_CDP/);
  assert.match(bad({ HERMES_FACTORY_URL: 'https://agent.example', HERMES_FACTORY_SECRET_FILE: secret,
    HERMES_FACTORY_SYNC_ENABLED: 'true' }), /HERMES_FACTORY_SOURCE/);
  const leaked = bad({ HERMES_FACTORY_SECRET: SECRET });
  assert.match(leaked, /SECRET_FILE/);
  assert.ok(!leaked.includes(SECRET));
});

test('only a listed operator on the tailnet host gets in, and writes must be same-origin', async t => {
  const { send } = await start(t, workspace(t));
  const status = async (method, path, headers) => (await send(method, path, { headers })).status;
  const { origin, ...reader } = OPERATOR;
  assert.equal(await status('GET', '/', reader), 200);
  assert.equal(await status('GET', '/production/runs', reader), 200);
  assert.equal(await status('GET', '/', { host: HOST }), 403);
  assert.equal(await status('GET', '/', { ...reader, 'tailscale-user-login': 'someone@example.com' }), 403);
  assert.equal(await status('GET', '/', { ...reader, host: 'evil.example' }), 421);
  assert.equal(await status('POST', '/production/sync', reader), 403);
  assert.equal(await status('POST', '/production/sync', { ...reader, origin: 'https://evil.example' }), 403);
  assert.equal(await status('POST', '/production/sync', OPERATOR), 400);
  // 容器自己：健康檢查與取像頁讀得到，API 碰不到
  const local = { host: '127.0.0.1:8080' };
  assert.equal(await status('GET', '/?capture', local), 200);
  assert.equal(await status('GET', '/health/live', local), 200);
  for (const path of ['/production/runs', '/hermes/queue', '/vision/status']) assert.equal(await status('GET', path, local), 403);
  assert.equal(await status('POST', '/', local), 403);
  assert.equal(await status('GET', '/', { ...local, 'tailscale-user-login': USER }), 421);
});

test('serves only built files and the listed routes', async t => {
  const hermes = await fakeHermes(t), dir = workspace(t);
  const { send } = await start(t, dir, { HERMES_FACTORY_URL: hermes.url, HERMES_FACTORY_SECRET_FILE: join(dir, 'secret') });
  const asset = await send('GET', '/assets/app-1.js');
  assert.match(asset.headers['content-type'], /javascript/);
  assert.match(asset.headers['cache-control'], /immutable/);
  assert.equal((await send('GET', '/')).headers['cache-control'], 'no-cache');
  for (const path of ['/.env', '/../secret', '/%2e%2e/secret', '/assets/../../secret', '/%', '/factory/queue', '/api/x', '/evidence/rounds/x',
    '/hermes/events', '/hermes/../factory/events', '/vision/other', '/production/other']) {
    const res = await send('GET', path);
    assert.equal(res.status, 404, path);
    assert.ok(!res.text.includes(SECRET));
  }
  assert.equal((await send('POST', '/evidence/rounds/x', { body: {} })).status, 404);
  assert.equal((await send('PUT', '/hermes/queue', { body: { mode: 'demo' } })).status, 404);
  assert.deepEqual(hermes.seen, []); // 上面沒有一個出站
  assert.equal((await send('GET', '/hermes/queue')).json.mode, 'fifo');
  const moved = await send('GET', '/hermes/conversations/moved'); // 不跟著上游轉去別的主機
  assert.deepEqual([moved.status, moved.headers.location], [302, undefined]);
  assert.equal((await send('POST', '/hermes/conversations', { body: 'x'.repeat(64 * 1024 + 1) })).status, 413);
  assert.equal((await send('POST', '/production/runs', { body: 'x'.repeat(4 * 1024 * 1024 + 1) })).status, 413);
  assert.equal((await send('POST', '/production/runs', { body: 'null' })).status, 400);
});

test('takes a normal batch and refuses scenarios with injected faults', async t => {
  const { send, factory } = await start(t, workspace(t));
  const good = input('SO-001'), bad = input('SO-001', presetScenario('swap', good.revisions[0].operations));
  for (const path of ['/production/plans/verify', '/production/runs']) {
    const res = await send('POST', path, { body: bad });
    assert.equal(res.status, 403);
    assert.equal(res.json.code, 'injection_disabled');
    assert.equal((await send('POST', path, { body: { ...good, scenario: null } })).status, 403);
  }
  assert.equal(factory.production.ledger.listRuns().length, 0);
  const made = await send('POST', '/production/runs', { body: good });
  assert.equal(made.status, 201);
  // 派工由伺服器發布，瀏覽器不能自己送事件、報工或截圖
  const { id } = made.json.run;
  while (!factory.production.ledger.getRun(id).state.published) await new Promise(r => setTimeout(r, 5));
  for (const path of [`/production/runs/${id}/mes/publish_schedule`, `/production/runs/${id}/events`])
    assert.equal((await send('POST', path, { body: {} })).json.code, 'server_driven');
  assert.equal((await send('POST', `/vision/read?run=${id}`, { body: 'x' })).status, 404);
  assert.equal((await send('POST', '/production/commands/start', { body: { run_id: id } })).json.code, 'not_producible'); // 沒有取像程序
});

test('one Factory AI task at a time, across tabs and restarts, without blocking queries, stop or tool results', async t => {
  const hermes = await fakeHermes(t), dir = workspace(t);
  const extra = { HERMES_FACTORY_URL: hermes.url, HERMES_FACTORY_SECRET_FILE: join(dir, 'secret') };
  const { send, factory } = await start(t, dir, extra);
  const message = (to, cid, id) => to('POST', `/hermes/conversations/${cid}/messages`, { body: { text: 'x', client_request_id: id } });
  hermes.state.delay = 30;
  const both = await Promise.all([message(send, 'a', 'q1'), message(send, 'b', 'q2')]);
  assert.deepEqual(both.map(r => r.status).sort(), [202, 409]);
  const [won, lost, again] = both[0].status === 202 ? ['a', 'b', 'q1'] : ['b', 'a', 'q2'];
  assert.equal(both.find(r => r.status === 409).json.error, BUSY);
  assert.equal(hermes.conversations.get(lost), undefined);

  const run = hermes.conversations.get(won).run;
  assert.equal((await message(send, won, again)).json.run_id, run); // 斷線重送拿回原任務
  assert.equal((await message(send, won, 'other')).status, 409);
  assert.equal((await send('GET', '/hermes/conversations')).status, 200);
  assert.equal((await send('POST', `/hermes/runs/${run}/tool-results/c1`, { body: {} })).status, 200);
  assert.equal((await send('POST', `/hermes/runs/${run}/stop`, { body: {} })).status, 200);

  await factory.close();
  const second = await start(t, dir, extra);
  assert.equal((await message(second.send, lost, 'q3')).status, 409);
  hermes.conversations.get(won).run = null;
  assert.equal((await message(second.send, lost, 'q3')).status, 202);
});

test('Hermes down or unset leaves planning, production and readiness working', async t => {
  const dir = workspace(t), { send } = await start(t, dir);
  assert.equal((await send('GET', '/hermes/queue')).status, 503);
  const ready = await send('GET', '/health/ready');
  assert.equal(ready.status, 200);
  assert.deepEqual(ready.json, { ok: true, checks: { database: 'ok', volume: 'ok', vision: 'ready', capture: 'disabled' }, hermes: 'disabled' });
  assert.equal((await send('POST', '/production/runs', { body: input('SO-001') })).status, 201);

  const other = workspace(t);
  const down = await start(t, other, { HERMES_FACTORY_URL: 'http://127.0.0.1:1', HERMES_FACTORY_SECRET_FILE: join(other, 'secret') });
  assert.equal((await down.send('GET', '/hermes/queue')).status, 502);
  assert.equal((await down.send('POST', '/hermes/conversations/a/messages', { body: { client_request_id: 'q' } })).status, 502);
  assert.equal((await down.send('GET', '/health/ready')).status, 200);
});

test('a capture browser that is down makes the service not ready, and shots fail instead of falling back', async t => {
  const { send, factory } = await start(t, workspace(t), { FACTORY_CAPTURE_CDP: 'http://127.0.0.1:1' });
  await assert.rejects(factory.capture.shoot({ view: { run: { id: 'x' } } }), /取像程序沒有就緒/);
  assert.equal((await send('GET', '/health/ready')).status, 503);
  assert.equal((await send('GET', '/health/live')).status, 200);
  assert.equal((await send('GET', '/production/runs')).status, 200);
});

test('a ledger write that fails, such as on a full disk, makes the service not ready and names the error until a write goes through', async t => {
  // startFactory 在第一個 await 之前就開好批次帳，start 一呼叫就認得到它的連線
  const disk = ledgerDisk(() => start(t, workspace(t))), { send } = await disk.value, body = input('SO-001');
  const healthy = { ok: true, checks: { database: 'ok', volume: 'ok', vision: 'ready', capture: 'disabled' }, hermes: 'disabled' };
  assert.deepEqual((await send('GET', '/health/ready')).json, healthy);
  disk.fill();
  assert.equal((await send('POST', '/production/runs', { body })).status, 409);
  const ready = await send('GET', '/health/ready');
  assert.equal(ready.status, 503);
  assert.deepEqual([ready.json.ok, ready.json.checks.database, ready.json.checks.volume, ready.json.writeFailure.message],
    [false, 'write_failed', 'ok', 'database or disk is full']);
  assert.equal((await send('GET', '/health/live')).status, 200);

  disk.free();
  assert.equal((await send('POST', '/production/runs', { body })).status, 201);
  assert.deepEqual((await send('GET', '/health/ready')).json, healthy);
});

test('SIGTERM cuts open streams, closes both databases and keeps the batch', async t => {
  const hermes = await fakeHermes(t), dir = workspace(t);
  const env = envOf(dir, { HERMES_FACTORY_URL: hermes.url, HERMES_FACTORY_SECRET_FILE: join(dir, 'secret'), PATH: process.env.PATH });
  const child = spawn(process.execPath, [join(import.meta.dirname, '../server/index.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  let out = '';
  child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
  while (!/http:\/\/\S+/.test(out)) { await new Promise(r => setTimeout(r, 20)); assert.equal(child.exitCode, null, out); }
  const send = await controlled(sender(/http:\/\/\S+/.exec(out)[0]));
  const { json } = await send('POST', '/production/runs', { body: input('SO-001') });
  const stream = send('GET', '/hermes/runs/r1/events', { headers: { ...OPERATOR, 'last-event-id': '7' } });
  while (!hermes.seen.includes('GET /runs/r1/events')) await new Promise(r => setTimeout(r, 10));
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  assert.match((await stream).text, /"after":"7"/);
  assert.deepEqual(await exited, [0, null]);
  assert.ok(!out.includes(SECRET));
  assert.deepEqual(readdirSync(join(dir, 'data')).filter(f => /-(wal|shm)$/.test(f)), []); // 兩庫都正常關閉
  const { factory } = await start(t, dir);
  assert.equal(factory.production.ledger.getRun(json.run.id).run.id, json.run.id);
});

test('the private server never loads Vite or dev-only modules', () => {
  const root = join(import.meta.dirname, '..'), seen = new Set(), queue = [join(root, 'server/index.js')], packages = new Set();
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    for (const [, spec] of readFileSync(file, 'utf8').matchAll(/^(?:import|export)\b[^;]*?from '([^']+)'/gm)) {
      if (spec.startsWith('.')) { const next = join(file, '..', spec); assert.ok(existsSync(next), next); queue.push(next); }
      else if (!spec.startsWith('node:')) packages.add(spec.split('/')[0]);
    }
  }
  assert.deepEqual([...packages], ['zxing-wasm']);
  assert.ok(![...seen].some(f => /evidence-server|dev-server/.test(f)));
});
