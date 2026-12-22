// 私有服務的本機演練（P7-2）：真的 server/index.js ＋ 真的無畫面瀏覽器 ＋ 假 Hermes，資料放 --out，不碰 .local/production。
// 前面放一個代替 Tailscale Serve 的轉送（補登入帳號與網域），所以走的是跟 VPS 相同的存取檢查。
//   npm run build:private
//   node tools/p7-private-rehearsal.mjs --chrome <chrome-headless-shell> --out <空資料夾> [--batches 3]   伺服器推進完整批
//     [--faults]  另跑一批：中途關掉瀏覽器到停線、接回後恢復，再重啟服務、恢復，最後備份並還原到新卷
//   node tools/p7-private-rehearsal.mjs --chrome … --out … --serve 8090      開著給瀏覽器操作，Ctrl+C 結束
// 批次由服務自己推進（P7-3），這支只經 HTTP 取得控制權、建批、開始與恢復，跟分頁一樣。讀值只來自取像程序。
import { execFileSync, spawn } from 'node:child_process';
import { createServer, request } from 'node:http';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { readConfig } from '../server/config.js';
import { backup, restore } from '../server/backup.js';
import { startFactory } from '../server/index.js';
import { ORDERS } from '../src/config.js';
import { batchInput } from '../src/plan-approval.js';
import { restorePlan, runLayout } from '../src/plan-state.js';
import { createControl } from '../src/control.js';
import { FINAL, productionClient } from '../src/production-driver.js';
import { BASELINE } from '../src/scenario-readings.js';

const { values: opt } = parseArgs({ options: { chrome: { type: 'string' }, out: { type: 'string' }, batches: { type: 'string', default: '1' },
  faults: { type: 'boolean' }, serve: { type: 'string' }, gl: { type: 'string', default: 'swiftshader' } } });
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
const launch = () => spawn(resolve(opt.chrome), [`--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${join(out, 'chrome')}`, '--no-first-run',
  '--window-size=1280,800', `--use-angle=${opt.gl}`, '--enable-unsafe-swiftshader', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', 'about:blank'],
  { stdio: 'ignore', env: { PATH: process.env.PATH, HOME: join(out, 'chrome') } });
let chrome = launch();
async function quit() {
  if (chrome.exitCode !== null || chrome.signalCode !== null) return;
  const gone = new Promise(done => chrome.once('exit', done));
  chrome.kill();
  await Promise.race([gone, sleep(3000)]);
  if (chrome.exitCode === null && chrome.signalCode === null) { chrome.kill('SIGKILL'); await gone; }
}
const usage = () => {
  const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,rss=,time='], { encoding: 'utf8' }).trim().split('\n').map(l => l.trim().split(/\s+/));
  const ids = new Set([String(chrome.pid)]);
  for (let grew = true; grew;) { grew = false; for (const [pid, ppid] of rows) if (ids.has(ppid) && !ids.has(pid)) { ids.add(pid); grew = true; } }
  const mine = rows.filter(r => ids.has(r[0])), seconds = t => t.split(':').reverse().reduce((a, v, i) => a + Number(v) * 60 ** i, 0);
  return { rssMB: Math.round(mine.reduce((a, r) => a + r[2] / 1024, 0)), cpu: mine.reduce((a, r) => a + seconds(r[3]), 0) };
};
const stat = xs => { const s = [...xs].sort((a, b) => a - b), q = p => Math.round(s[Math.ceil(s.length * p) - 1]); return { p50: q(.5), p95: q(.95), max: q(1) }; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

const config = readConfig({ FACTORY_HOST: HOST, FACTORY_OPERATORS: USER, FACTORY_DATA: join(out, 'data'), PORT: '0',
  HERMES_FACTORY_URL: await listen(hermes), HERMES_FACTORY_SECRET_FILE: join(out, 'secret'), FACTORY_CAPTURE_CDP: `http://127.0.0.1:${CDP_PORT}` });
let factory = await startFactory(config);
const requests = [];
const serve = createServer((req, res) => {
  const started = performance.now(), { port } = new URL(factory.url); // 服務重啟後埠號會換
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
  await quit();
  process.exit(code);
}

const until = async (what, ok, seconds = 60) => {
  for (let i = 0; i < seconds * 20; i++) { if (await ok()) return; await sleep(50); }
  throw new Error(`等不到：${what}`);
};
await until('取像程序', () => factory.capture.status().state === 'ready').catch(() => {});
console.log('取像程序', factory.capture.status(), '就緒檢查', await (await fetch(`${factory.url}/health/ready`)).json());
if (opt.serve) {
  console.log(`開啟 ${front}`);
  process.once('SIGINT', () => { writeFileSync(join(out, 'requests.json'), JSON.stringify(requests)); finish(0); });
  process.once('SIGTERM', () => { writeFileSync(join(out, 'requests.json'), JSON.stringify(requests)); finish(0); });
} else {
  const report = { batches: [] };
  const control = createControl({ holder: 'rehearsal', base: `${front}/production`,
    fetch: (url, init) => fetch(url, { ...init, headers: { ...init?.headers, origin: front } }) });
  const api = productionClient({ base: `${front}/production`, fetch: control.fetch });
  const { applied } = restorePlan(null), sim = runLayout(applied.layout, 'SO-001', applied.resources).run;
  const must = async (what, reply) => { const r = await reply; if (!r.ok) throw new Error(`${what}：${r.message ?? r.code}`); return r; };
  const view = id => factory.production.ledger.getRun(id), ready = async () => (await api.live()).cameras?.ready === true;
  async function begin() {
    const { run } = await must('建批', api.create(batchInput({ ...applied, orderId: 'SO-001', recipeVersion: ORDERS['SO-001'].recipe.version }, sim,
      { approvalId: crypto.randomUUID(), scenario: BASELINE })));
    await until('就緒', async () => view(run.id).state.published && await ready());
    await must('倍率', api.command('rate', { rate: 1800 }));
    await must('開始', api.command('start', { run_id: run.id }));
    return run.id;
  }
  const finished = id => () => FINAL.has(view(id).state.status) || view(id).state.status === 'stopped';
  const resume = async id => { await until('相機接回', ready); await must('恢復', api.command('resume', { run_id: id, operator: '演練' })); };
  // 每道關卡恰好一次、讀值全部一致、截圖都是這一批的
  function check(id) {
    const { state, events, transactions } = view(id), reads = events.filter(e => e.type === 'recognition.completed');
    return { id, status: state.status, stops: events.filter(e => e.type === 'interlock.raised').map(e => e.reason), reads: reads.length,
      match: reads.filter(e => e.result === 'match').length, trackIn: state.counts.trackIn, trackOut: state.counts.trackOut, transactions: transactions.length,
      own: reads.every(e => e.reading.capture?.id === e.event_id), renderMs: stat(reads.map(e => e.reading.timing.render)) };
  }
  const passed = b => b.status === 'completed' && b.own && b.transactions === 85 && [b.reads, b.match, b.trackIn, b.trackOut].every(n => n === 42);
  let ok = false;
  try {
    if (!await control.start()) throw new Error('拿不到控制權');
    for (let n = 0; n < Number(opt.batches); n++) {
      const before = usage(), began = performance.now(), id = await begin();
      await until('批次結束', finished(id), 120);
      const after = usage();
      report.batches.push({ ...check(id), seconds: +((performance.now() - began) / 1000).toFixed(1),
        chrome: { rssMB: after.rssMB, cpuSeconds: +(after.cpu - before.cpu).toFixed(1) }, nodeMB: Math.round(process.memoryUsage().rss / 2 ** 20) });
      console.log(JSON.stringify(report.batches.at(-1)));
    }
    if (opt.faults) {
      const id = await begin();
      await until('先做幾道', () => view(id).state.counts.trackOut >= 6);
      await quit();
      const lostAt = performance.now();
      await until('取像失聯停線', finished(id), 60);
      const lost = { heldSeconds: +((performance.now() - lostAt) / 1000).toFixed(1), reason: view(id).state.interlock?.reason,
        unreadable: view(id).state.counts.recognition.unreadable, refused: (await api.command('resume', { run_id: id, operator: '演練' })).code };
      chrome = launch();
      await resume(id);
      await until('再做幾道', () => view(id).state.counts.trackOut >= 20);
      await factory.close();
      factory = await startFactory(config);
      const reason = (await factory.runner.restored, view(id).state.interlock?.reason);
      await resume(id);
      await must('倍率', api.command('rate', { rate: 1800 }));
      await until('批次結束', finished(id), 120);
      report.faults = { ...check(id), lost, restart: reason };
      await factory.close();
      const made = backup({ data: join(out, 'data'), to: join(out, 'backups') });
      report.restore = await restore({ from: made.path, data: join(out, 'restored') });
      console.log(JSON.stringify(report.faults), JSON.stringify(report.restore));
    }
    const f = report.faults;
    ok = report.batches.every(b => passed(b) && !b.stops.length) && (!f || (passed(f) && f.stops.join() === 'capture_lost,service_restart'
      && f.lost.unreadable === 0 && f.lost.refused === 'capture_lost' && report.restore.pending === 0));
  } catch (error) { report.error = error.stack; console.error(error); }
  writeFileSync(join(out, 'report.json'), JSON.stringify(report, null, 1));
  console.log(ok ? '通過' : '沒有通過');
  await finish(ok ? 0 : 1);
}
