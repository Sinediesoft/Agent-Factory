// P7-2 前的容量試驗（計畫 D4、D5）：無畫面瀏覽器用 CPU 畫 3D，跑完一整批 SO-001，量取像的時間、CPU 與記憶體。
// 建置檔由這支自己的 HTTP 服務提供，批次帳、MES 與截圖都在暫存目錄，不碰 .local/production。
//
//   NODE_ENV=development npx vite build --mode development --outDir <建置目錄>
//   node tools/p7-capture-capacity.mjs --dist <建置目錄> --chrome <chrome-headless-shell> --out <結果目錄>
//        [--gl swiftshader|metal|gl] [--page wall|command] [--rate 1800] [--duty 0.33]
// --duty 是每 100 毫秒讓瀏覽器跑的比例（其餘時間 SIGSTOP）：核心數 × duty 就是它最多用到的核數，單執行緒的段落會壓得更慢，偏保守。
// macOS 沒有 cgroup，記憶體只是參考；到 Linux 用同一支在受限容器裡重跑。
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { cpus } from 'node:os';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { MockMes } from '../services/mes/mock-mes.js';
import { ProductionLedger } from '../services/production/store.js';
import { createDecoder } from '../services/vision/decode.js';
import { createVisionService } from '../services/vision/service.js';
import { createCaptureStore } from '../services/vision/store.js';
import { productionRoutes } from '../src/production-server.js';
import { visionRoutes } from '../src/vision-server.js';

const { values: opt } = parseArgs({ options: { dist: { type: 'string' }, chrome: { type: 'string' }, out: { type: 'string' },
  gl: { type: 'string', default: 'swiftshader' }, page: { type: 'string', default: 'wall' }, rate: { type: 'string', default: '1800' },
  duty: { type: 'string', default: '1' }, limit: { type: 'string', default: '240' } } });
const dist = resolve(opt.dist), out = resolve(opt.out), sleep = ms => new Promise(r => setTimeout(r, ms));
if (existsSync(out) && readdirSync(out).length) throw new Error(`${out} 不是空的`);
mkdirSync(join(out, 'chrome'), { recursive: true });

// ── 服務 ──
const mes = new MockMes({ path: join(out, 'mes.sqlite') }), ledger = new ProductionLedger({ path: join(out, 'production.sqlite'), mes });
const store = createCaptureStore(join(out, 'captures'));
const vision = createDecoder().then(decoder => createVisionService({ decoder, store, runOf: id => ledger.getRun(id) }));
const routes = [productionRoutes(ledger), visionRoutes({ vision, store })];
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.json': 'application/json' };
const server = createServer((req, res) => {
  const next = i => i < routes.length ? routes[i](req, res, () => next(i + 1)) : file();
  const file = () => {
    const path = decodeURIComponent(new URL(req.url, 'http://x').pathname), at = join(dist, path === '/' ? 'index.html' : path);
    if (!at.startsWith(dist) || !existsSync(at) || !statSync(at).isFile()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': MIME[extname(at)] ?? 'application/octet-stream' });
    res.end(readFileSync(at));
  };
  next(0);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));

// ── 瀏覽器（CDP）──
const chrome = spawn(resolve(opt.chrome), ['--remote-debugging-port=0', `--user-data-dir=${join(out, 'chrome', 'profile')}`, '--no-first-run',
  '--window-size=1280,800', `--use-angle=${opt.gl}`, ...(opt.gl === 'swiftshader' ? ['--enable-unsafe-swiftshader'] : []), 'about:blank'],
  { cwd: join(out, 'chrome'), stdio: ['ignore', 'ignore', 'pipe'] });
let stderr = '';
const endpoint = await new Promise((ok, no) => {
  chrome.stderr.on('data', d => { stderr += d; const m = /listening on (ws:\S+)/.exec(stderr); if (m) ok(m[1]); });
  chrome.once('exit', code => no(new Error(`瀏覽器結束（${code}）：${stderr.slice(-400)}`)));
  setTimeout(no, 30000, new Error('瀏覽器沒有起來')).unref();
});

// 行程樹的 CPU 秒數與 RSS（共用頁會重複算，偏高）
const seconds = t => t.split(/[:-]/).reverse().reduce((a, v, i) => a + Number(v) * [1, 60, 3600, 86400][i], 0);
let pids = [];
function tree() {
  const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,rss=,time='], { encoding: 'utf8' }).trim().split('\n').map(l => l.trim().split(/\s+/));
  const ids = new Set([String(chrome.pid)]);
  for (let grew = true; grew;) { grew = false; for (const [pid, ppid] of rows) if (ids.has(ppid) && !ids.has(pid)) { ids.add(pid); grew = true; } }
  const mine = rows.filter(r => ids.has(r[0]));
  pids = mine.map(r => Number(r[0]));
  return { cpu: mine.reduce((a, r) => a + seconds(r[3]), 0), rss: mine.reduce((a, r) => a + r[2] / 1024, 0) };
}
let peak = 0, nodePeak = 0;
const sampler = setInterval(() => { peak = Math.max(peak, tree().rss); nodePeak = Math.max(nodePeak, process.memoryUsage().rss / 2 ** 20); }, 1000);
const signal = name => { for (const pid of pids) try { process.kill(pid, name); } catch {} };
const duty = Number(opt.duty), PERIOD = 100;
let throttling = duty < 1;
const throttle = (async () => {
  tree();
  while (throttling) { signal('SIGSTOP'); await sleep(PERIOD * (1 - duty)); signal('SIGCONT'); await sleep(PERIOD * duty); }
})();
const mark = () => { const n = process.cpuUsage(); return { at: performance.now(), browser: tree().cpu, node: (n.user + n.system) / 1e6 }; };
const since = a => { const b = mark(), wall = (b.at - a.at) / 1000;
  return { wall: +wall.toFixed(2), browserCpu: +(b.browser - a.browser).toFixed(2), nodeCpu: +(b.node - a.node).toFixed(2), cores: +((b.browser - a.browser + b.node - a.node) / wall).toFixed(2) }; };

const report = { gl: opt.gl, page: opt.page, rate: Number(opt.rate), duty: Number(opt.duty), host: { cpu: cpus()[0].model, count: cpus().length, platform: process.platform } };
// 單執行緒對照：同一段計算在 VPS 再跑一次，就能換算 CPU 秒數
{ const c = process.cpuUsage(); let x = 0; for (let i = 0; i < 3e7; i++) x = (x + i * i) % 1000003; const d = process.cpuUsage(c); report.reference = +((d.user + d.system) / 1e6).toFixed(3) + (x < 0 ? 1 : 0); }
try {
  const ws = new WebSocket(endpoint), waiting = new Map(), errors = [];
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
  let seq = 0;
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) { const { ok, no } = waiting.get(m.id); waiting.delete(m.id); m.error ? no(new Error(m.error.message)) : ok(m.result); }
    else if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
  };
  const send = (method, params = {}, sessionId) => new Promise((ok, no) => { waiting.set(++seq, { ok, no }); ws.send(JSON.stringify({ id: seq, method, params, sessionId })); });
  const { targetInfos } = await send('Target.getTargets');
  const { sessionId } = await send('Target.attachToTarget', { targetId: targetInfos.find(t => t.type === 'page').targetId, flatten: true });
  await send('Runtime.enable', {}, sessionId); await send('Page.enable', {}, sessionId);
  const js = async code => {
    const r = await send('Runtime.evaluate', { expression: code, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  const until = async (what, test, ms = 120000) => { for (const end = Date.now() + ms; ; await sleep(200)) { const v = await test(); if (v) return v; if (Date.now() > end) throw new Error(`等不到：${what}`); } };
  const click = text => js(`(()=>{const b=[...document.querySelectorAll('button')].find(b=>b.textContent.includes(${JSON.stringify(text)})&&!b.disabled&&!b.hidden);b?.click();return !!b})()`);

  let from = mark();
  await send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/#${opt.page}` }, sessionId);
  await until('頁面載入', () => js(`document.readyState==='complete'&&!!document.getElementById('speed-select')&&document.getElementById('completion-time').textContent!=='—'`));
  report.renderer = await js(`(()=>{const g=document.createElement('canvas').getContext('webgl2'),e=g?.getExtension('WEBGL_debug_renderer_info');return e?g.getParameter(e.UNMASKED_RENDERER_WEBGL):null})()`);
  await until('建立批次', () => click('建立批次'));
  await until('相機就緒', () => js(`[...document.querySelectorAll('button')].some(b=>b.textContent.includes('開始生產')&&!b.disabled&&!b.hidden)`));
  report.load = since(from);
  from = mark(); await sleep(5000); report.idle = since(from);
  await js(`(()=>{const s=document.getElementById('speed-select');s.value=${JSON.stringify(opt.rate)};s.dispatchEvent(new Event('change'))})()`);
  const id = ledger.listRuns()[0].id;
  from = mark(); await click('開始生產');
  await until('批次結束', () => ['completed', 'terminated', 'stopped'].includes(ledger.getRun(id).state.status), Number(opt.limit) * 1000).catch(e => { report.problem = e.message; });
  report.batch = since(from);
  const view = ledger.getRun(id), reads = view.events.filter(e => e.type === 'recognition.completed');
  report.status = view.state.status; report.done = view.state.done ?? null; report.pageErrors = errors;
  report.stops = view.events.filter(e => e.type === 'interlock.raised').length;
  report.shots = reads.length; report.sample = reads[0];
  const stat = xs => { const s = xs.filter(Number.isFinite).sort((a, b) => a - b), q = p => +s[Math.min(s.length - 1, Math.ceil(s.length * p) - 1)]?.toFixed(1); return s.length ? { p50: q(.5), p95: q(.95), max: q(1) } : null; };
  const timings = reads.map(e => e.reading?.timing ?? e.timing ?? {});
  report.timingMs = Object.fromEntries([...new Set(timings.flatMap(Object.keys))].map(k => [k, stat(timings.map(t => t[k]))]));
  const dir = join(out, 'captures', id);
  report.captureKB = existsSync(dir) ? Math.round(readdirSync(dir).reduce((a, f) => a + statSync(join(dir, f)).size, 0) / 1024) : 0;
  ws.close();
} finally {
  throttling = false; await throttle; clearInterval(sampler); report.peakMB = { browser: Math.round(peak), node: Math.round(nodePeak) };
  chrome.kill(); await Promise.race([new Promise(r => chrome.once('exit', r)), sleep(5000)]);
  server.closeAllConnections(); server.close(); ledger.close(); mes.close();
  writeFileSync(join(out, 'report.json'), JSON.stringify(report, null, 1));
}
console.log(JSON.stringify(report));
process.exit(0);
