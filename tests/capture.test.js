// 取像程序的連線端（server/capture.js）遇到瀏覽器當掉。瀏覽器是假的 CDP 端點，真的由 tools/p7-image-smoke.mjs 跑。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createCapture } from '../server/capture.js';

// 只會收短訊息、照 id 回覆的 WebSocket 伺服器。收到 dieOn 這個方法就切斷連線
async function fakeBrowser(t, dieOn) {
  const calls = [], server = createServer((req, res) => {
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
        const { id, method } = JSON.parse(body);
        calls.push(method);
        const reply = Buffer.from(JSON.stringify({ id, result: { targetInfos: [], targetId: 't', sessionId: 's' } }));
        socket.write(Buffer.concat([Buffer.from([0x81, reply.length]), reply]));
        if (method === dieOn) { socket.end(); return; }
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}`, calls };
}

test('a browser that dies while the capture page is loading is noticed at once, not after the load timeout', async t => {
  const browser = await fakeBrowser(t, 'Page.navigate'), warnings = [];
  const capture = createCapture({ cdp: browser.url, page: 'http://127.0.0.1:1/?capture', log: { info() {}, warn: m => warnings.push(m) } });
  t.after(() => capture.stop());
  for (const end = Date.now() + 5000; capture.status().state !== 'down' && Date.now() < end;) await new Promise(r => setTimeout(r, 10));
  assert.deepEqual([capture.status().state, capture.status().error], ['down', '取像瀏覽器斷線']);
  assert.equal(browser.calls.at(-1), 'Page.navigate');
});
