// P8-3 的取像頁驗收：冷啟、零業務請求、只留一頁、關掉操作分頁仍完批、P03 追溯。跑在私有服務的本機演練環境（private-stage.mjs）。
//   npm run build:private
//   node tools/p8-capture-check.mjs --chrome <chrome-headless-shell> --out <空資料夾> [--runs 5] [--dist <另一份建置>] [--gl swiftshader]
// 每一輪都是新的資料夾、新的瀏覽器設定檔與新的服務（冷啟），跑兩批 SO-001：
//   第 1 批 400×：開著一個操作分頁，做了幾道後關掉它、控制權也不再續租，逾期（30 秒）時批次還在跑，之後要照樣完成
//   第 2 批 1800×：服務重啟、取像頁重開之後再跑一批
// 只從外面看：取像頁前面放一個轉送，請求一到就記（串流或還沒回完的也算）；CDP 讀取像瀏覽器的分頁、取像頁的儲存、DOM 與閒置時的工作時間；
// 帳本與截圖檔讀資料夾。正式版不加測試入口。
// 任一項不過、不足 5 輪或執行例外都非零退出。
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createCapture, openCdp } from '../server/capture.js';
import { ORDERS } from '../src/config.js';
import { createControl } from '../src/control.js';
import { batchInput } from '../src/plan-approval.js';
import { restorePlan, runLayout } from '../src/plan-state.js';
import { productionClient } from '../src/production-client.js';
import { FINAL } from '../src/production-driver.js';
import { BASELINE } from '../src/scenario-readings.js';
import { inspectCapture, launchChrome, listen, openStage, quitChrome, sleep, until } from './private-stage.mjs';

const { values: opt } = parseArgs({ options: { chrome: { type: 'string' }, out: { type: 'string' }, runs: { type: 'string', default: '5' },
  dist: { type: 'string' }, gl: { type: 'string', default: 'swiftshader' } } });
if (!opt.chrome || !opt.out) { console.error('要給 --chrome 與 --out'); process.exit(2); }
if (existsSync(resolve(opt.out)) && readdirSync(resolve(opt.out)).length) { console.error(`${resolve(opt.out)} 不是空的`); process.exit(2); }
const out = resolve(opt.out), dist = resolve(opt.dist ?? join(import.meta.dirname, '../dist-private')), runs = Number(opt.runs);
const CAPTURE_CDP = 9333, OPERATOR_CDP = 9334, API = /^\/(hermes|production|vision|health|evidence)(\/|$)/;
const checks = [], report = { dist, gl: opt.gl, runs: [], checks };
const check = (name, ok, detail = null) => { checks.push({ name, ok: Boolean(ok), detail }); console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : ` ${JSON.stringify(detail)}`}`); };
const ms = since => Math.round(performance.now() - since);
// 冷啟時服務比瀏覽器先起來，第一次常是「連不上取像瀏覽器」；其他連線錯誤（取像頁打不開、橋接介面未定義、模型載不完）都算失敗
const failures = warnings => warnings.filter(m => !/連不上取像瀏覽器/.test(m));
const { applied } = restorePlan(null), sim = runLayout(applied.layout, 'SO-001', applied.resources).run;

// 在取像頁裡讀（不改任何東西）：橋接介面、DOM、儲存與載入過的別處資源
const PROBE = `(async () => ({
  bridge: [typeof window.factoryCapture?.ready?.then, typeof window.factoryCapture?.open, typeof window.factoryCapture?.shoot],
  body: [...document.body.children].map(e => e.tagName),
  consoleUi: document.body.querySelectorAll('nav, main, header, footer, [data-view], #hermes-panel').length,
  local: Object.keys(localStorage), session: Object.keys(sessionStorage), cookie: document.cookie,
  databases: ((await indexedDB.databases?.()) ?? []).map(d => d.name),
  foreign: performance.getEntriesByType('resource').map(e => e.name).filter(url => new URL(url).origin !== location.origin),
}))()`;

// 取像頁前面的轉送：請求一到就記下，再照原樣轉給這一次的服務（Host 換回服務的本機位址，存取檢查跟直連一樣）。
// 每次連線用不同的埠，重啟後舊頁的埠跟新頁不同，才驗得到「換了埠也關掉舊頁」
function captureFront() {
  const seen = []; let target = null;
  const server = createServer((req, res) => {
    seen.push({ method: req.method, path: req.url });
    const call = request({ hostname: target.hostname, port: target.port, method: req.method, path: req.url, headers: { ...req.headers, host: target.host } },
      reply => { res.writeHead(reply.statusCode, reply.headers); reply.pipe(res); });
    call.on('error', () => res.destroy()); res.on('close', () => call.destroy()); req.pipe(call);
  });
  return { seen, server, aim(page) { target = new URL(page); } };
}
// 轉送記到的請求：業務 API 與建置裡沒有的檔都不該出現（/ 是 index.html）
const served = seen => {
  const paths = seen.map(r => new URL(r.path, 'http://x').pathname);
  return { requests: seen.length, api: paths.filter(p => API.test(p)), unknown: paths.filter(p => !API.test(p) && !isFile(join(dist, p === '/' ? 'index.html' : decodeURIComponent(p)))) };
};

async function browser(port) {
  const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  return openCdp(webSocketDebuggerUrl);
}
// 取像瀏覽器裡開著幾個取像頁，只有一頁且是現在這個服務的才讀它；其他分頁只該剩瀏覽器開機的 about:blank。
// idleMs 給了就量那段時間的腳本與工作時間（主畫面迴圈會讓它一直忙）
async function capturePage(page, idleMs = 0) {
  const link = await inspectCapture(CAPTURE_CDP);
  try {
    if (link.urls.length !== 1 || link.urls[0] !== page) return { pages: link.urls.length, urls: link.urls, others: link.others };
    const { result, exceptionDetails } = await link.send('Runtime.evaluate', { expression: PROBE, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    const probe = { pages: 1, others: link.others, ...result.value };
    if (idleMs) {
      await link.send('Performance.enable');
      const metric = async () => Object.fromEntries((await link.send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
      const a = await metric(); await sleep(idleMs); const b = await metric();
      probe.idle = { ms: idleMs, taskSeconds: +(b.TaskDuration - a.TaskDuration).toFixed(3), scriptSeconds: +(b.ScriptDuration - a.ScriptDuration).toFixed(3) };
    }
    return probe;
  } finally { link.close(); }
}
const isFile = path => existsSync(path) && statSync(path).isFile();
// 取像頁該有的樣子：只有一頁、沒有別的分頁殘留、橋接介面齊全、只有一張畫布、沒有控制台、沒碰儲存與別處的資源；轉送只記到建置裡的靜態檔
const clean = (p, s) => p.pages === 1 && p.others.join() === 'about:blank' && p.bridge.every(t => t === 'function') && p.body.join() === 'CANVAS' && p.consoleUi === 0
  && !p.local.length && !p.session.length && !p.cookie && !p.databases.length && !p.foreign.length && !s.api.length && !s.unknown.length;

for (let n = 1; n <= runs; n++) {
  const dir = join(out, `run-${n}`), logs = [], began = performance.now(), row = { n };
  const tap = log => ({ ...log, info: m => { logs.push({ level: 'info', at: ms(began), m }); log.info(m); },
    warn: m => { logs.push({ level: 'warn', at: ms(began), m }); log.warn(m); } });
  let stage = null, operator = null, page = null, connects = 0;
  const fronts = [captureFront(), captureFront()]; // 開服務一次、重啟一次
  try {
    const urls = await Promise.all(fronts.map(f => listen(f.server)));
    const connectCapture = args => {
      const k = connects++;
      if (k >= fronts.length) throw new Error('服務重開的次數比預備的轉送多');
      fronts[k].aim(args.page); page = `${urls[k]}/?capture`;
      return createCapture({ ...args, page, log: tap(args.log) });
    };
    stage = await openStage({ chrome: opt.chrome, out: dir, gl: opt.gl, dist, cdpPort: CAPTURE_CDP, connectCapture });
    const { front } = stage, view = id => stage.factory.production.ledger.getRun(id);
    row.ready = { state: stage.factory.capture.status().state, ms: ms(began), warnings: logs.filter(l => l.level === 'warn').map(l => l.m) };
    let dead = false; // 操作分頁關掉後，它的控制權不再續租
    const holder = name => createControl({ holder: name, base: `${front}/production`,
      fetch: (url, init) => dead && name === 'tab-1' ? Promise.reject(new Error('分頁已關')) : fetch(url, { ...init, headers: { ...init?.headers, origin: front } }) });
    const must = async (what, reply) => { const r = await reply; if (!r.ok) throw new Error(`${what}：${r.message ?? r.code}`); return r; };
    // 建批到拍下第一張：open 是相機就緒（取像頁換批、試拍），first 是第一筆辨識
    async function begin(api, rate) {
      const t0 = performance.now();
      const { run } = await must('建批', api.create(batchInput({ ...applied, orderId: 'SO-001', recipeVersion: ORDERS['SO-001'].recipe.version }, sim,
        { approvalId: crypto.randomUUID(), scenario: BASELINE })));
      await until('相機就緒', async () => view(run.id).state.published && (await api.live()).cameras?.ready === true);
      const open = ms(t0);
      await must('倍率', api.command('rate', { rate }));
      await must('開始', api.command('start', { run_id: run.id }));
      await until('第一張取像', () => view(run.id).events.some(e => e.type === 'recognition.completed'), 60);
      return { id: run.id, open, first: ms(t0) };
    }
    const finished = id => () => FINAL.has(view(id).state.status) || view(id).state.status === 'stopped';
    // 一批的帳：每道關卡恰好一次、交易逐筆確認、P03 七道各有讀值、進出站與存檔的截圖
    function batch(id) {
      const { run, state, events, transactions } = view(id), reads = events.filter(e => e.type === 'recognition.completed');
      const p03 = run.revisions.find(r => r.revision === state.revision).operations.filter(o => o.piece === 'P03').map(op => {
        const mine = reads.filter(e => e.operation_id === op.id), has = type => events.some(e => e.type === type && e.operation_id === op.id);
        const shots = mine.map(e => join(dir, 'data', 'captures', id, `${encodeURIComponent(e.event_id)}.raw.png`));
        return { op: op.id, station: op.station, reads: mine.length, match: mine.filter(e => e.result === 'match').length, trackIn: has('mes.track_in'), trackOut: has('mes.track_out'),
          own: mine.every(e => e.reading.capture?.id === e.event_id), shots: shots.map(f => isFile(f) ? createHash('sha256').update(readFileSync(f)).digest('hex').slice(0, 16) : null) };
      });
      return { id, status: state.status, stops: events.filter(e => e.type === 'interlock.raised').map(e => e.reason), reads: reads.length,
        match: reads.filter(e => e.result === 'match').length, trackIn: state.counts.trackIn, trackOut: state.counts.trackOut,
        transactions: transactions.length, confirmed: transactions.filter(t => t.state === 'confirmed').length, own: reads.every(e => e.reading.capture?.id === e.event_id), p03 };
    }

    // 第 1 批：操作分頁開著，做了幾道就關掉，控制權不再續租
    const tab = holder('tab-1');
    if (!await tab.start()) throw new Error('拿不到控制權');
    const chrome = launchChrome({ chrome: opt.chrome, profile: join(dir, 'operator'), port: OPERATOR_CDP, gl: opt.gl });
    operator = chrome;
    await until('操作者瀏覽器', () => fetch(`http://127.0.0.1:${OPERATOR_CDP}/json/version`).then(r => r.ok, () => false));
    const first = await begin(productionClient({ base: `${front}/production`, fetch: tab.fetch }), 400);
    const link = await browser(OPERATOR_CDP);
    const { targetId } = await link.send('Target.createTarget', { url: front });
    const { sessionId } = await link.send('Target.attachToTarget', { targetId, flatten: true });
    const shows = async () => (await link.send('Runtime.evaluate', { expression: `document.getElementById('production-id')?.textContent`, returnByValue: true }, sessionId)).result.value;
    await until('操作分頁顯示這一批', async () => (await shows())?.startsWith(first.id), 60);
    await until('先做幾道', () => view(first.id).state.counts.trackOut >= 6);
    row.operatorClosed = { trackOut: view(first.id).state.counts.trackOut };
    link.close(); dead = true; await quitChrome(chrome); operator = null;
    const closedAt = performance.now(), leases = stage.factory.production.control;
    await until('控制權逾期', () => leases.current() === null || finished(first.id)(), 60);
    row.leaseGone = { afterClose: ms(closedAt), lease: leases.current(), status: view(first.id).state.status, trackOut: view(first.id).state.counts.trackOut };
    await until('第 1 批結束', finished(first.id), 180);
    row.batch1 = { ...first, ...batch(first.id), afterClose: ms(closedAt) };
    row.page1 = await capturePage(page, 3000);

    // 第 2 批：服務重啟，新的連線關掉舊的取像頁、開新的一頁
    const restartAt = performance.now();
    await stage.restart();
    await until('取像程序接回', () => stage.factory.capture.status().state === 'ready', 60);
    row.restart = { ms: ms(restartAt), warnings: logs.filter(l => l.level === 'warn' && l.at >= restartAt - began).map(l => l.m) };
    const next = holder('tab-2');
    if (!await next.start()) throw new Error('重啟後拿不到控制權');
    const second = await begin(productionClient({ base: `${front}/production`, fetch: next.fetch }), 1800);
    row.page2 = await capturePage(page);
    await until('第 2 批結束', finished(second.id), 120);
    row.batch2 = { ...second, ...batch(second.id) };
  } catch (error) { row.error = error.stack; console.error(error); }
  finally {
    if (operator) await quitChrome(operator);
    await stage?.close();
    for (const f of fronts) { f.server.closeAllConnections(); f.server.close(); }
  }
  [row.served1, row.served2] = fronts.map(f => served(f.seen));
  row.logs = logs;
  report.runs.push(row);
  console.log(JSON.stringify({ n, ready: row.ready, first: row.batch1 && [row.batch1.open, row.batch1.first], second: row.batch2 && [row.batch2.open, row.batch2.first], error: row.error?.split('\n')[0] }));
}

const done = report.runs.filter(r => !r.error);
const whole = b => b?.status === 'completed' && b.own && b.stops.length === 0 && b.transactions === 85 && b.confirmed === 85
  && [b.reads, b.match, b.trackIn, b.trackOut].every(x => x === 42) && b.p03.length === 7
  && b.p03.every(o => o.reads >= 1 && o.match >= 1 && o.trackIn && o.trackOut && o.own && o.shots.length === o.reads && o.shots.every(Boolean));
// 開批（相機就緒）與首張取像等不到會擲錯，所以「跑完、沒有例外」就是每輪兩批都等到了
check(`冷啟 5 輪以上都跑完，每輪兩批的開批與首張取像都等到了（跑了 ${runs} 輪）`, runs >= 5 && done.length === runs, report.runs.filter(r => r.error).map(r => [r.n, r.error.split('\n')[0]]));
check('每輪冷啟取像程序都就緒，就緒前除了等瀏覽器起來，沒有連線失敗（橋接介面未定義會在這裡）', done.length && done.every(r => r.ready.state === 'ready' && !failures(r.ready.warnings).length), done.map(r => r.ready));
check('每輪第 1 批：關掉操作分頁、控制權在生產中逾期，之後仍完批，42 道、85 筆交易全確認、P03 七道可追溯',
  done.length && done.every(r => r.leaseGone.lease === null && r.leaseGone.status === 'running' && whole(r.batch1)), done.map(r => r.batch1 && { leaseGone: r.leaseGone, ...r.batch1, p03: r.batch1.p03.length }));
check('取像頁只有一頁、只有一張畫布、沒有控制台、沒碰儲存、業務請求 0', done.length && done.every(r => clean(r.page1, r.served1)), done.map(r => [r.page1, r.served1]));
check('取像頁閒置 3 秒的工作時間 ≤ 0.1 秒（沒有主畫面迴圈）', done.length && done.every(r => r.page1.idle?.taskSeconds <= 0.1), done.map(r => r.page1.idle));
check('服務重啟後取像程序接回，舊頁關掉、只剩新的一頁，業務請求 0', done.length && done.every(r => !failures(r.restart.warnings).length && clean(r.page2, r.served2)), done.map(r => [r.restart, r.page2, r.served2]));
check('重啟後第 2 批完整完成', done.length && done.every(r => whole(r.batch2)), done.map(r => r.batch2 && { ...r.batch2, p03: r.batch2.p03.length }));
// 每輪都是同一份建置、同一個批號，P03 的截圖應該逐位元相同
const same = b => new Set(done.map(r => JSON.stringify(r[b].p03.map(o => o.shots)))).size === 1;
check('各輪 P03 的截圖逐位元相同（兩批分開比）', done.length === runs && same('batch1') && same('batch2'), ['batch1', 'batch2'].map(b => done.map(r => r[b].p03.map(o => o.shots).flat())));
const ok = checks.every(c => c.ok);
writeFileSync(join(out, 'report.json'), JSON.stringify(report, null, 1));
console.log(`${checks.filter(c => c.ok).length}/${checks.length}`, ok ? '通過' : '沒有通過');
process.exit(ok ? 0 : 1);
