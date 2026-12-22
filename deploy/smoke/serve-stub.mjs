// 代替 tailscale 容器的替身，只給映像試跑用（compose.smoke.yaml）：
//   0.0.0.0:18080     Tailscale Serve：補上網域與登入帳號再轉給 factory。x-smoke-user 可換帳號，none 是不帶
//   127.0.0.1:1055    對外的 HTTP 代理：只接 CONNECT，全部導到下面的假 Hermes
//   127.0.0.1:9443    假 Hermes：核對簽章，錯的回 401；只有佇列與空的對話清單
import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { createServer as createTls } from 'node:https';
import { connect } from 'node:net';

const { SMOKE_HOST: HOST, SMOKE_OPERATOR: OPERATOR } = process.env, read = name => readFileSync(`/smoke/out/${name}`);
const secret = read('factory_hmac').toString().trim();
let tunnels = 0;

createServer((req, res) => {
  const { 'x-smoke-user': as = OPERATOR, ...headers } = req.headers;
  headers.host = HOST;
  delete headers['tailscale-user-login'];
  if (as !== 'none') headers['tailscale-user-login'] = as;
  const up = request({ hostname: '127.0.0.1', port: 8080, method: req.method, path: req.url, headers }, reply => {
    // 上游沒傳完就斷，瀏覽器這端也斷（真的 Serve 也是），pipe 不會替我們做
    res.writeHead(reply.statusCode, reply.headers); reply.pipe(res); reply.on('close', () => { if (!reply.complete) res.destroy(); });
  });
  up.on('error', () => { if (res.headersSent) res.destroy(); else { res.writeHead(502); res.end('{}'); } });
  res.on('close', () => up.destroy());
  req.pipe(up);
}).listen(18080, '0.0.0.0');

createServer((_, res) => { res.writeHead(405); res.end(); }).on('connect', (_, socket, head) => {
  tunnels++;
  const up = connect(9443, '127.0.0.1', () => {
    socket.write('HTTP/1.1 200 OK\r\n\r\n'); up.write(head); up.pipe(socket); socket.pipe(up);
  });
  up.on('error', () => socket.destroy()); socket.on('error', () => up.destroy());
}).listen(1055, '127.0.0.1');

createTls({ key: read('hermes.key'), cert: read('hermes.pem') }, async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const signed = createHmac('sha256', secret).update(`${req.headers['x-agent-timestamp']}.${req.method}.${req.url}.`)
    .update(Buffer.concat(chunks)).digest('hex');
  const got = Buffer.from(String(req.headers['x-agent-signature'])), want = Buffer.from(`sha256=${signed}`);
  const ok = got.length === want.length && timingSafeEqual(got, want);
  res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
  res.end(JSON.stringify(ok ? { mode: 'fifo', conversations: [], tunnels } : { error: 'bad signature' }));
}).listen(9443, '127.0.0.1');

process.once('SIGTERM', () => process.exit(0));
process.once('SIGUSR2', () => process.exit(1)); // 試跑用：當成異常結束，Docker 要把它重開
