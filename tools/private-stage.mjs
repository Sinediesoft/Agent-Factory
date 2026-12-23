// 私有服務的本機演練環境（P7-2，P7-4 抽出共用）：真的 server/index.js ＋ 真的無畫面取像瀏覽器 ＋ 假 Hermes，資料放 out，
// 不碰 .local/production。前面放一個代替 Tailscale Serve 的轉送（補登入帳號與網域），走的是跟 VPS 相同的存取檢查。
//   openStage({ chrome, out, gl, port, connectCapture, dist, env, secret }) → { front, factory, requests, hermesSeen, … }
//     front：瀏覽器用的網址；factory：目前的服務（restart 後換新的）；quit／relaunch：關掉與重開取像瀏覽器
//     env：另加的服務設定（例如改接真的 Mail-Agent、開履歷同步）；restart(env) 換設定重開，之後的重開沿用
import { spawn } from 'node:child_process';
import { createServer, request } from 'node:http';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { openCdp } from '../server/capture.js';
import { readConfig } from '../server/config.js';
import { startFactory } from '../server/index.js';

const HOST = 'factory.example.ts.net', USER = 'operator@example.com';
export const sleep = ms => new Promise(r => setTimeout(r, ms));
export async function until(what, ok, seconds = 60) {
  for (let i = 0; i < seconds * 20; i++) { if (await ok()) return; await sleep(50); }
  throw new Error(`等不到：${what}`);
}
export const listen = (server, port = 0) => new Promise(done => server.listen(port, '127.0.0.1', () => done(`http://127.0.0.1:${server.address().port}`)));

// 假 Hermes：只回佇列與空的對話清單，送訊息一律忙碌。seen 記下收到的每個請求與有沒有簽章
export function fakeHermes(seen = []) {
  return createServer((req, res) => {
    seen.push({ method: req.method, path: req.url, signed: Boolean(req.headers['x-agent-signature'] && req.headers['x-agent-timestamp']) });
    const at = req.url.replace('/factory', ''), body = at === '/queue' ? { mode: 'fifo' } : { conversations: [{ id: 'other', active_run: 'run-1' }], id: 'mine' };
    res.writeHead(req.method === 'POST' && at === '/conversations' ? 201 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
}

// 旗標跟 deploy/capture.Dockerfile 相同（少了容器才需要的）。profile 是這個瀏覽器自己的資料夾
export function launchChrome({ chrome, profile, port, gl = 'swiftshader', size = '1280,800' }) {
  mkdirSync(profile, { recursive: true });
  return spawn(resolve(chrome), [`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--no-first-run', `--window-size=${size}`,
    `--use-angle=${gl}`, '--enable-unsafe-swiftshader', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', 'about:blank'],
  { stdio: 'ignore', env: { PATH: process.env.PATH, HOME: profile } });
}
// 從外面看取像瀏覽器（P8-3）：列出開著的取像頁（不論哪個埠，演練的服務每次重啟換埠）與其他分頁，只有一頁取像頁時接上它。
// send 是那一頁的 CDP，只拿來讀，10 秒沒回就擲錯（頁面當掉時呼叫不會回）；用完 close。
// 別用 Runtime.queryObjects：chrome-headless-shell 154 的取像頁會當掉
export async function inspectCapture(port = 9333) {
  const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const link = await openCdp(webSocketDebuggerUrl);
  try {
    const { targetInfos } = await link.send('Target.getTargets');
    const tabs = targetInfos.filter(t => t.type === 'page'), pages = tabs.filter(t => URL.canParse(t.url) && new URL(t.url).search === '?capture');
    const sessionId = pages.length === 1 ? (await link.send('Target.attachToTarget', { targetId: pages[0].targetId, flatten: true })).sessionId : null;
    const send = (method, params = {}) => Promise.race([link.send(method, params, sessionId),
      sleep(10000).then(() => { throw new Error(`取像頁沒有回應 ${method}`); })]);
    return { urls: pages.map(t => t.url), others: tabs.filter(t => !pages.includes(t)).map(t => t.url), send, close: () => link.close() };
  } catch (error) { link.close(); throw error; }
}
export async function quitChrome(chrome) {
  if (chrome.exitCode !== null || chrome.signalCode !== null) return;
  const gone = new Promise(done => chrome.once('exit', done));
  chrome.kill();
  await Promise.race([gone, sleep(3000)]);
  if (chrome.exitCode === null && chrome.signalCode === null) { chrome.kill('SIGKILL'); await gone; }
}

export async function openStage({ chrome: path, out, gl, port = 0, cdpPort = 9333, connectCapture, dist, env = {}, secret = 'rehearsal-secret' }) {
  if (existsSync(out) && readdirSync(out).length) throw new Error(`${out} 不是空的`);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'secret'), `${secret}\n`);
  const hermesSeen = [], hermes = fakeHermes(hermesSeen);
  const launch = () => launchChrome({ chrome: path, profile: join(out, 'chrome'), port: cdpPort, gl });
  const base = { FACTORY_HOST: HOST, FACTORY_OPERATORS: USER, FACTORY_DATA: join(out, 'data'), PORT: '0',
    HERMES_FACTORY_URL: await listen(hermes), HERMES_FACTORY_SECRET_FILE: join(out, 'secret'), FACTORY_CAPTURE_CDP: `http://127.0.0.1:${cdpPort}`, ...(dist && { FACTORY_DIST: resolve(dist) }), ...env };
  let config = readConfig(base);
  const start = () => startFactory(config, connectCapture && { connectCapture });
  const requests = [];
  const stage = { requests, hermesSeen, chrome: launch(), factory: null, front: null,
    quit: () => quitChrome(stage.chrome),
    relaunch() { stage.chrome = launch(); },
    async restart(more) {
      await stage.factory.close();
      if (more) config = readConfig(Object.assign(base, more));
      stage.factory = await start();
    },
    async close() {
      serve.closeAllConnections(); serve.close();
      await stage.factory.close();
      hermes.closeAllConnections(); hermes.close();
      await stage.quit();
    } };
  const serve = createServer((req, res) => {
    const started = performance.now(), { port: up } = new URL(stage.factory.url); // 服務重啟後埠號會換
    // Serve 對外是 https://HOST；瀏覽器這裡走 http://127.0.0.1，只有同一來源的 Origin 才換成對外的
    const origin = req.headers.origin === `http://${req.headers.host}` ? { origin: `https://${HOST}` } : {};
    const call = request({ hostname: '127.0.0.1', port: up, method: req.method, path: req.url,
      headers: { ...req.headers, host: HOST, 'tailscale-user-login': USER, ...origin } }, reply => {
      requests.push({ method: req.method, path: req.url, status: reply.statusCode, ms: Math.round(performance.now() - started) });
      // 上游沒傳完就斷（例如 Hermes 串流中斷），瀏覽器這端也要斷，才會續傳；pipe 不會替我們做
      res.writeHead(reply.statusCode, reply.headers); reply.pipe(res); reply.on('close', () => { if (!reply.complete) res.destroy(); });
    });
    call.on('error', () => res.destroy()); res.on('close', () => call.destroy()); req.pipe(call);
  });
  try {
    stage.factory = await start();
    stage.front = await listen(serve, port);
  } catch (error) {
    // 起到一半失敗也收掉已經開的取像瀏覽器與假 Hermes，不然瀏覽器會留著占住除錯埠
    serve.close(); hermes.closeAllConnections(); hermes.close();
    await stage.factory?.close();
    await stage.quit();
    throw error;
  }
  await until('取像程序', () => stage.factory.capture.status().state === 'ready').catch(() => {});
  return stage;
}
