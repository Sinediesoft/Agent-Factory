// 私有服務的本機演練（P7-2）。環境見 private-stage.mjs，資料放 --out。
//   npm run build:private
//   node tools/p7-private-rehearsal.mjs --chrome <chrome-headless-shell> --out <空資料夾> [--batches 3]   伺服器推進完整批
//     [--faults]  另跑一批：中途關掉瀏覽器到停線、接回後恢復，再重啟服務、恢復，最後備份並還原到新卷
//   node tools/p7-private-rehearsal.mjs --chrome … --out … --serve 8090      開著給瀏覽器操作，Ctrl+C 結束
// 批次由服務自己推進（P7-3），這支只經 HTTP 取得控制權、建批、開始與恢復，跟分頁一樣。讀值只來自取像程序。
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { backup, restore } from '../server/backup.js';
import { ORDERS } from '../src/config.js';
import { batchInput } from '../src/plan-approval.js';
import { restorePlan, runLayout } from '../src/plan-state.js';
import { createControl } from '../src/control.js';
import { FINAL, productionClient } from '../src/production-driver.js';
import { BASELINE } from '../src/scenario-readings.js';
import { openStage, until } from './private-stage.mjs';

const { values: opt } = parseArgs({ options: { chrome: { type: 'string' }, out: { type: 'string' }, batches: { type: 'string', default: '1' },
  faults: { type: 'boolean' }, serve: { type: 'string' }, gl: { type: 'string', default: 'swiftshader' } } });
const out = resolve(opt.out), stage = await openStage({ chrome: opt.chrome, out, gl: opt.gl, port: Number(opt.serve ?? 0) });
const { front, requests } = stage;
const usage = () => {
  const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,rss=,time='], { encoding: 'utf8' }).trim().split('\n').map(l => l.trim().split(/\s+/));
  const ids = new Set([String(stage.chrome.pid)]);
  for (let grew = true; grew;) { grew = false; for (const [pid, ppid] of rows) if (ids.has(ppid) && !ids.has(pid)) { ids.add(pid); grew = true; } }
  const mine = rows.filter(r => ids.has(r[0])), seconds = t => t.split(':').reverse().reduce((a, v, i) => a + Number(v) * 60 ** i, 0);
  return { rssMB: Math.round(mine.reduce((a, r) => a + r[2] / 1024, 0)), cpu: mine.reduce((a, r) => a + seconds(r[3]), 0) };
};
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
