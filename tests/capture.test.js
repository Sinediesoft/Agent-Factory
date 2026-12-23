// 取像程序的連線端（server/capture.js）遇到瀏覽器當掉。瀏覽器是假的 CDP 端點，真的由 tools/p7-image-smoke.mjs 跑。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createCapture } from '../server/capture.js';

// 只會收短訊息、照 id 回覆的 WebSocket 伺服器。收到 dieOn 這個方法就切斷連線；targets 是 Target.getTargets 回的頁面，
// navigateError 給了就讓 Page.navigate 回這個錯誤。closed 記下被關掉的頁面
async function fakeBrowser(t, { dieOn, targets = [], navigateError } = {}) {
  const calls = [], closed = [], server = createServer((req, res) => {
    res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${server.address().port}/browser` }));
  });
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on('error', () => {});
    let seen = Buffer.alloc(0);
    socket.on('data', chunk => {
      seen = Buffer.concat([seen, chunk]);
      while (seen.length >= 2) {
        const short = seen[1] & 127, at = short === 126 ? 4 : 2, size = short === 126 ? seen.readUInt16BE(2) : short;
        if (seen.length < at + 4 + size) return;
        const mask = seen.subarray(at, at + 4), body = Buffer.from(seen.subarray(at + 4, at + 4 + size).map((b, i) => b ^ mask[i % 4]));
        const opcode = seen[0] & 15;
        seen = seen.subarray(at + 4 + size);
        if (opcode !== 1) { socket.destroy(); return; }
        const { id, method, params } = JSON.parse(body);
        calls.push(method);
        if (method === 'Target.closeTarget') closed.push(params.targetId);
        const reply = Buffer.from(JSON.stringify({ id, result: { targetInfos: targets, targetId: 't', sessionId: 's',
          ...(method === 'Page.navigate' && navigateError && { errorText: navigateError }) } }));
        const head = reply.length < 126 ? [0x81, reply.length] : [0x81, 126, reply.length >> 8, reply.length & 255];
        socket.write(Buffer.concat([Buffer.from(head), reply]));
        if (method === dieOn) { socket.end(); return; }
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}`, calls, closed };
}
const until = async (ok, ms = 5000) => { for (const end = Date.now() + ms; !ok() && Date.now() < end;) await new Promise(r => setTimeout(r, 10)); };
const quiet = { info() {}, warn() {} };

test('a browser that dies while the capture page is loading is noticed at once, not after the load timeout', async t => {
  const browser = await fakeBrowser(t, { dieOn: 'Page.navigate' }), warnings = [];
  const capture = createCapture({ cdp: browser.url, page: 'http://127.0.0.1:1/?capture', log: { info() {}, warn: m => warnings.push(m) } });
  t.after(() => capture.stop());
  for (const end = Date.now() + 5000; capture.status().state !== 'down' && Date.now() < end;) await new Promise(r => setTimeout(r, 10));
  assert.deepEqual([capture.status().state, capture.status().error], ['down', '取像瀏覽器斷線']);
  assert.equal(browser.calls.at(-1), 'Page.navigate');
});

// P8-3：每次接上都只留一個取像頁。演練的服務重啟時換埠，上一個服務的取像頁網址不同，也要關掉；別的頁面不動
test('connecting closes capture pages left on any port of the same host, and leaves other pages alone', async t => {
  const page = 'http://127.0.0.1:1/?capture', targets = [
    { type: 'page', targetId: 'old-port', url: 'http://127.0.0.1:5555/?capture' }, { type: 'page', targetId: 'same', url: page },
    { type: 'page', targetId: 'blank', url: 'about:blank' }, { type: 'page', targetId: 'console', url: 'http://127.0.0.1:1/' },
    { type: 'page', targetId: 'other-path', url: 'http://127.0.0.1:1/app.html?capture' }, { type: 'page', targetId: 'other-host', url: 'http://factory-b:1/?capture' },
    { type: 'service_worker', targetId: 'worker', url: page }];
  const browser = await fakeBrowser(t, { dieOn: 'Page.navigate', targets });
  const capture = createCapture({ cdp: browser.url, page, log: quiet });
  t.after(() => capture.stop());
  await until(() => capture.status().state === 'down');
  assert.deepEqual(browser.closed, ['old-port', 'same']);
});

// 開到一半失敗（這裡是網址打不開）時，這次開的頁面也關掉，重試幾次都不會堆出空白頁或錯誤頁
test('a capture page that fails to open is closed instead of left behind', async t => {
  const browser = await fakeBrowser(t, { navigateError: 'net::ERR_CONNECTION_REFUSED' });
  const capture = createCapture({ cdp: browser.url, page: 'http://127.0.0.1:1/?capture', log: quiet });
  t.after(() => capture.stop());
  await until(() => capture.status().state === 'down');
  await until(() => browser.closed.length > 0);
  assert.equal(capture.status().error, '取像頁打不開：net::ERR_CONNECTION_REFUSED');
  assert.deepEqual(browser.closed, ['t']);
});
