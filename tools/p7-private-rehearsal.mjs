// 私有服務的本機演練（P7-2）：真的 server/index.js ＋ 真的無畫面瀏覽器 ＋ 假 Hermes，資料放 --out，不碰 .local/production。
// 前面放一個代替 Tailscale Serve 的轉送（補登入帳號與網域），所以走的是跟 VPS 相同的存取檢查。
//   npm run build:private
//   node tools/p7-private-rehearsal.mjs --chrome <chrome-headless-shell> --out <空資料夾> [--batches 3]   取像程序跑完整批
//   node tools/p7-private-rehearsal.mjs --chrome … --out … --serve 8090      開著給瀏覽器操作，Ctrl+C 結束
// 取像批次由這支在 Node 推進，讀值只來自取像程序；正式的伺服器推進在 P7-3。
import { execFileSync, spawn } from 'node:child_process';
import { createServer, request } from 'node:http';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { readConfig } from '../server/config.js';
import { startFactory } from '../server/index.js';
import { ORDERS } from '../src/config.js';
import { batchInput } from '../src/plan-approval.js';
import { restorePlan, runLayout } from '../src/plan-state.js';
import { FINAL, createProductionDriver, productionClient } from '../src/production-driver.js';
import { BASELINE } from '../src/scenario-readings.js';

const { values: opt } = parseArgs({ options: { chrome: { type: 'string' }, out: { type: 'string' }, batches: { type: 'string', default: '1' },
  serve: { type: 'string' }, gl: { type: 'string', default: 'swiftshader' } } });
const out = resolve(opt.out), HOST = 'factory.example.ts.net', USER = 'operator@example.com', CDP_PORT = 9333;
if (existsSync(out) && readdirSync(out).length) throw new Error(`${out} 不是空的`);
mkdirSync(join(out, 'chrome'), { recursive: true });
writeFileSync(join(out, 'secret'), 'rehearsal-secret\n');
const listen = (server, port = 0) => new Promise(done => server.listen(port, '127.0.0.1', () => done(`http://127.0.0.1:${server.address().port}`)));

// 假 Hermes：只回佇列與空的對話清單，送訊息一律忙碌
const hermes = createServer((req, res) => {
  const path = req.url.replace('/factory', ''), body = path === '/queue' ? { mode: 'fifo' } : { conversations: [{ id: 'other', active_run: 'run-1' }], id: 'mine' };
  res.writeHead(req.method === 'POST' && path === '/conversations' ? 201 : 200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
});
// 旗標跟 deploy/capture.Dockerfile 相同（少了容器才需要的）
const chrome = spawn(resolve(opt.chrome), [`--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${join(out, 'chrome')}`, '--no-first-run',
  '--window-size=1280,800', `--use-angle=${opt.gl}`, '--enable-unsafe-swiftshader', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', 'about:blank'],
  { stdio: 'ignore', env: { PATH: process.env.PATH, HOME: join(out, 'chrome') } });
const usage = () => {
  const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,rss=,time='], { encoding: 'utf8' }).trim().split('\n').map(l => l.trim().split(/\s+/));
  const ids = new Set([String(chrome.pid)]);
  for (let grew = true; grew;) { grew = false; for (const [pid, ppid] of rows) if (ids.has(ppid) && !ids.has(pid)) { ids.add(pid); grew = true; } }
  const mine = rows.filter(r => ids.has(r[0])), seconds = t => t.split(':').reverse().reduce((a, v, i) => a + Number(v) * 60 ** i, 0);
  return { rssMB: Math.round(mine.reduce((a, r) => a + r[2] / 1024, 0)), cpu: mine.reduce((a, r) => a + seconds(r[3]), 0) };
};
const stat = xs => { const s = [...xs].sort((a, b) => a - b), q = p => Math.round(s[Math.ceil(s.length * p) - 1]); return { p50: q(.5), p95: q(.95), max: q(1) }; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

const factory = await startFactory(readConfig({ FACTORY_HOST: HOST, FACTORY_OPERATORS: USER, FACTORY_DATA: join(out, 'data'), PORT: '0',
  HERMES_FACTORY_URL: await listen(hermes), HERMES_FACTORY_SECRET_FILE: join(out, 'secret'), FACTORY_CAPTURE_CDP: `http://127.0.0.1:${CDP_PORT}` }));
const requests = [];
const serve = createServer((req, res) => {
  const started = performance.now(), { port } = new URL(factory.url);
  // Serve 對外是 https://HOST；瀏覽器這裡走 http://127.0.0.1，只有同一來源的 Origin 才換成對外的
  const origin = req.headers.origin === `http://${req.headers.host}` ? { origin: `https://${HOST}` } : {};
  const up = request({ hostname: '127.0.0.1', port, method: req.method, path: req.url,
    headers: { ...req.headers, host: HOST, 'tailscale-user-login': USER, ...origin } }, reply => {
    requests.push({ method: req.method, path: req.url, status: reply.statusCode, ms: Math.round(performance.now() - started) });
    res.writeHead(reply.statusCode, reply.headers); reply.pipe(res);
  });
  up.on('error', () => res.destroy()); res.on('close', () => up.destroy()); req.pipe(up);
});
const front = await listen(serve, Number(opt.serve ?? 0));

async function finish(code) {
  serve.closeAllConnections(); serve.close();
  await factory.close();
  hermes.closeAllConnections(); hermes.close();
  if (chrome.exitCode === null) {
    const gone = new Promise(done => chrome.once('exit', done));
    chrome.kill();
    await Promise.race([gone, sleep(3000)]);
    if (chrome.exitCode === null && chrome.signalCode === null) chrome.kill('SIGKILL');
  }
  process.exit(code);
}

for (let i = 0; factory.capture.status().state !== 'ready' && i < 300; i++) await sleep(200);
console.log('取像程序', factory.capture.status(), '就緒檢查', await (await fetch(`${factory.url}/health/ready`)).json());
if (opt.serve) {
  console.log(`開啟 ${front}`);
  process.once('SIGINT', () => { writeFileSync(join(out, 'requests.json'), JSON.stringify(requests)); finish(0); });
  process.once('SIGTERM', () => { writeFileSync(join(out, 'requests.json'), JSON.stringify(requests)); finish(0); });
} else {
  const report = { batches: [] };
  try {
    const { applied } = restorePlan(null), sim = runLayout(applied.layout, 'SO-001', applied.resources).run;
    const api = productionClient({ base: `${front}/production`, fetch: (url, init) => fetch(url, { ...init, headers: { ...init.headers, origin: front } }) });
    for (let n = 0; n < Number(opt.batches); n++) {
      const shots = [], before = usage();
      const reader = async ({ run, operation, attempt, tick }) => {
        const began = performance.now();
        const { png, timing } = await factory.capture.shoot({ view: driver.batch, operationId: operation.id, attempt, tick });
        const captured = performance.now() - began;
        const { reading } = await (await factory.vision.vision).read({ runId: run.id, operationId: operation.id, attempt, png });
        shots.push({ operation: operation.id, render: timing.render, captured, total: performance.now() - began });
        return reading;
      };
      const driver = createProductionDriver({ api, reader, readTimeoutMs: 60000 });
      driver.clock.rate = 1e5;
      const run = await driver.create(batchInput({ ...applied, orderId: 'SO-001', recipeVersion: ORDERS['SO-001'].recipe.version }, sim,
        { approvalId: crypto.randomUUID(), scenario: BASELINE }));
      if (!run) throw new Error(driver.error);
      const began = performance.now();
      await driver.start();
      while (!FINAL.has(driver.status()) && driver.status() !== 'stopped') { driver.clock.rate = 1e5; driver.advance(performance.now()); await driver.settled(); await sleep(5); }
      const { events, state } = driver.batch, reads = events.filter(e => e.type === 'recognition.completed'), after = usage();
      report.batches.push({ id: run.id, status: state.status, stop: state.interlock ?? null, reads: reads.length, match: reads.filter(e => e.result === 'match').length,
        trackIn: state.counts.trackIn, trackOut: state.counts.trackOut, seconds: +((performance.now() - began) / 1000).toFixed(1),
        first: Math.round(shots[0].captured), renderMs: stat(shots.map(s => s.render)), captureMs: stat(shots.slice(1).map(s => s.captured)), totalMs: stat(shots.slice(1).map(s => s.total)),
        chrome: { rssMB: after.rssMB, cpuSeconds: +(after.cpu - before.cpu).toFixed(1) }, nodeMB: Math.round(process.memoryUsage().rss / 2 ** 20) });
      console.log(JSON.stringify(report.batches.at(-1)));
    }
  } catch (error) { report.error = error.stack; console.error(error); }
  writeFileSync(join(out, 'report.json'), JSON.stringify(report, null, 1));
  const passed = !report.error && report.batches.every(b => b.status === 'completed' && b.reads === 42 && b.match === 42 && b.trackOut === 42);
  console.log(passed ? '通過' : '沒有通過');
  await finish(passed ? 0 : 1);
}
