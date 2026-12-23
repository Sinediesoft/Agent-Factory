// 私有服務的本機演練（P7-2）。環境見 private-stage.mjs，資料放 --out。
//   npm run build:private
//   node tools/p7-private-rehearsal.mjs --chrome <chrome-headless-shell> --out <空資料夾> [--batches 3]   伺服器推進完整批
//     [--faults]  另跑一批：中途關掉瀏覽器到停線、接回後恢復，再重啟服務、恢復，最後備份並還原到新卷
//   每批另記取像瀏覽器的 RSS 峰值（從建批、換批前開始，每 0.5 秒採一次，記採樣數）與批末取像頁的 JS 堆積、DOM 節點；長跑（--batches 15）看這些。
//   批末的 RSS 先讀，之後才強制回收記憶體讀堆積，所以 RSS 只跟同一版工具跑的數字比（P8-3 的基準長跑也用這一版）
//   node tools/p7-private-rehearsal.mjs --chrome … --out … --serve 8090      開著給瀏覽器操作，Ctrl+C 結束
// 批次由服務自己推進（P7-3），這支只經 HTTP 取得控制權、建批、開始與恢復，跟分頁一樣。讀值只來自取像程序。
import { execFile } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { backup, restore } from '../server/backup.js';
import { ORDERS } from '../src/config.js';
import { batchInput } from '../src/plan-approval.js';
import { restorePlan, runLayout } from '../src/plan-state.js';
import { createControl } from '../src/control.js';
import { productionClient } from '../src/production-client.js';
import { FINAL } from '../src/production-driver.js';
import { BASELINE } from '../src/scenario-readings.js';
import { inspectCapture, openStage, until } from './private-stage.mjs';

const { values: opt } = parseArgs({ options: { chrome: { type: 'string' }, out: { type: 'string' }, batches: { type: 'string', default: '1' },
  faults: { type: 'boolean' }, serve: { type: 'string' }, gl: { type: 'string', default: 'swiftshader' } } });
const out = resolve(opt.out), stage = await openStage({ chrome: opt.chrome, out, gl: opt.gl, port: Number(opt.serve ?? 0) });
const { front, requests } = stage;
// 取像瀏覽器整個行程樹的 RSS 與 CPU 秒。不用同步的 ps：服務跟這支在同一個行程，卡住事件迴圈會拖慢批次
const ps = promisify(execFile);
const usage = async () => {
  const rows = (await ps('ps', ['-axo', 'pid=,ppid=,rss=,time='], { encoding: 'utf8' })).stdout.trim().split('\n').map(l => l.trim().split(/\s+/));
  const ids = new Set([String(stage.chrome.pid)]);
  for (let grew = true; grew;) { grew = false; for (const [pid, ppid] of rows) if (ids.has(ppid) && !ids.has(pid)) { ids.add(pid); grew = true; } }
  const mine = rows.filter(r => ids.has(r[0])), seconds = t => t.split(':').reverse().reduce((a, v, i) => a + Number(v) * 60 ** i, 0);
  return { rssMB: Math.round(mine.reduce((a, r) => a + r[2] / 1024, 0)), cpu: mine.reduce((a, r) => a + seconds(r[3]), 0) };
};
// 批次結束時的取像頁（P8-3）：先回收記憶體，再讀 JS 堆積與 DOM 節點數。快取的標記貼圖每張帶一個沒掛上頁面的 canvas，
// 所以「全部節點 − 掛在頁面上的節點」（detached）跟著貼圖快取增減，另有編 PNG 用的一張
async function capturePage() {
  const page = await inspectCapture();
  try {
    if (page.urls.length !== 1) return { pages: page.urls.length };
    await page.send('HeapProfiler.collectGarbage');
    await page.send('Performance.enable');
    const m = Object.fromEntries((await page.send('Performance.getMetrics')).metrics.map(x => [x.name, x.value]));
    const attached = await page.send('Runtime.evaluate', { returnByValue: true,
      expression: '(() => { let n = 1; const w = document.createTreeWalker(document); while (w.nextNode()) n++; return n; })()' });
    return { pages: 1, heapMB: +(m.JSHeapUsedSize / 2 ** 20).toFixed(1), nodes: m.Nodes, detached: m.Nodes - attached.result.value };
  } catch (error) { return { error: error.message }; } finally { page.close(); }
}
const stat = xs => { const s = [...xs].sort((a, b) => a - b), q = p => Math.round(s[Math.ceil(s.length * p) - 1]); return { p50: q(.5), p95: q(.95), max: q(1) }; };
const finish = code => stage.close().then(() => process.exit(code));
console.log('取像程序', stage.factory.capture.status(), '就緒檢查', await (await fetch(`${stage.factory.url}/health/ready`)).json());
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
  const view = id => stage.factory.production.ledger.getRun(id), ready = async () => (await api.live()).cameras?.ready === true;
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
      const before = await usage(), began = performance.now();
      // 從建批前就每 0.5 秒另採一次 RSS（取像頁換批、試拍也算在這一批），記峰值
      let peakMB = before.rssMB, samples = 0, sampling = true, id;
      const sampler = (async () => { while (sampling) { peakMB = Math.max(peakMB, (await usage()).rssMB); samples++; await new Promise(r => setTimeout(r, 500)); } })();
      try { id = await begin(); await until('批次結束', finished(id), 120); } finally { sampling = false; await sampler; }
      const after = await usage();
      report.batches.push({ ...check(id), seconds: +((performance.now() - began) / 1000).toFixed(1),
        chrome: { rssMB: after.rssMB, peakMB: Math.max(peakMB, after.rssMB), samples, cpuSeconds: +(after.cpu - before.cpu).toFixed(1) },
        page: await capturePage(), nodeMB: Math.round(process.memoryUsage().rss / 2 ** 20) });
      console.log(JSON.stringify(report.batches.at(-1)));
    }
    if (opt.faults) {
      const id = await begin();
      await until('先做幾道', () => view(id).state.counts.trackOut >= 6);
      await stage.quit();
      const lostAt = performance.now();
      await until('取像失聯停線', finished(id), 60);
      const lost = { heldSeconds: +((performance.now() - lostAt) / 1000).toFixed(1), reason: view(id).state.interlock?.reason,
        unreadable: view(id).state.counts.recognition.unreadable, refused: (await api.command('resume', { run_id: id, operator: '演練' })).code };
      stage.relaunch();
      await resume(id);
      await until('再做幾道', () => view(id).state.counts.trackOut >= 20);
      await stage.restart();
      const reason = (await stage.factory.runner.restored, view(id).state.interlock?.reason);
      await resume(id);
      await must('倍率', api.command('rate', { rate: 1800 }));
      await until('批次結束', finished(id), 120);
      report.faults = { ...check(id), lost, restart: reason };
      await stage.factory.close();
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
