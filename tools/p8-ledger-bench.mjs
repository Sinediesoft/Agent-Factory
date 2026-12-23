// 批次帳的查詢成本（P8-4）：1、50、100、250 批合成帳，量清單、最新批次、單批與驅動端接回最新批次。
//   node tools/p8-ledger-bench.mjs --out <空資料夾> [--sizes 1,50,100,250]
// 合成帳：先用驅動端直連批次帳跑完一批 SO-001（85 筆交易全確認），再複製成 N 批，每批晚 1 秒建立。
// 清單暖機 1 次後量 5 次，最新批次、單批與未決計數（status，看板與健康檢查用）量 50 次，接回量 5 次，都取中位數。接回走伺服器推進用的直連來源（ledgerClient），
// 另記驅動端對來源的呼叫、讀了幾批（清單算 N 批、單批算 1 批）與事件迴圈最大延遲（直連時查詢是同步的，延遲就是最久那一次）。
// P8-4 以前沒有 ledgerClient 與 latestRunId，這支跑不了舊版；舊版的數字是把這兩處換回舊介面（清單第一筆）量的。
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { MockMes } from '../services/mes/mock-mes.js';
import { ProductionLedger } from '../services/production/store.js';
import { ledgerClient } from '../src/production-client.js';
import { createProductionDriver } from '../src/production-driver.js';
import { input } from '../tests/production-harness.js';

const { values: opt } = parseArgs({ options: { out: { type: 'string' }, sizes: { type: 'string', default: '1,50,100,250' } } });
if (!opt.out) throw new Error('要給 --out');
const out = resolve(opt.out);
mkdirSync(out, { recursive: true });
if (readdirSync(out).length) throw new Error(`${out} 不是空的`);
const sizes = opt.sizes.split(',').map(Number);
// 代號跟 createRun 一樣補到 3 位，同一天第 1000 批是 -1000；排序先看建立時間，不受位數影響
if (!sizes.every((n, i) => Number.isInteger(n) && n >= 1 && n > (sizes[i - 1] ?? 0) && n <= 9999)) throw new Error('--sizes 要遞增，1～9999');


const dir = mkdtempSync(join(tmpdir(), 'p8-ledger-')), path = join(dir, 'production.sqlite');
const median = xs => [...xs].sort((a, b) => a - b)[xs.length >> 1];
const round = x => Math.round(x * 100) / 100;
function time(n, fn) {
  const ms = [];
  for (let i = 0; i < n; i++) { const t0 = performance.now(); fn(); ms.push(performance.now() - t0); }
  return { median: round(median(ms)), min: round(Math.min(...ms)), max: round(Math.max(...ms)), n };
}
const opened = [];
const open = () => { const mes = new MockMes(), ledger = new ProductionLedger({ path, mes }); opened.push(mes, ledger); return ledger; };

try {
  // 種子批：跟備份測試一樣用假時鐘把整批跑完
  const seedLedger = open();
  let at = 0;
  const seeder = createProductionDriver({ api: ledgerClient(seedLedger), now: () => at });
  const seed = await seeder.create(input('SO-001'));
  await seeder.start();
  seeder.setRate(1e6);
  while (seeder.status() === 'running') { seeder.advance(at += 100); await seeder.settled(); }
  const seedView = seedLedger.getRun(seed.id);
  if (seedView.state.status !== 'completed' || seedView.transactions.some(t => t.state !== 'confirmed'))
    throw new Error(`種子批沒有乾淨完成：${seedView.state.status}`);

  const db = new DatabaseSync(path);
  db.exec('pragma busy_timeout = 5000;');
  const row = db.prepare('select * from runs where id = ?').get(seed.id);
  const events = db.prepare('select * from events where production_run_id = ?').all(seed.id);
  const transactions = db.prepare('select * from transactions where production_run_id = ?').all(seed.id);
  const swap = (value, id) => typeof value === 'string' ? value.split(seed.id).join(id) : value;
  const insert = (table, record) => db.prepare(`insert into ${table} values (${Object.keys(record).map(() => '?').join(', ')})`)
    .run(...Object.values(record));
  let count = 1;
  function grow(to) {
    db.exec('begin immediate');
    for (; count < to; count++) {
      const id = `prod-${row.day}-${String(count + 1).padStart(3, '0')}`;
      const createdAt = new Date(Date.parse(row.created_at) + (count + 1) * 1000).toISOString();
      insert('runs', { id, day: row.day, created_at: createdAt, snapshot: JSON.stringify({ ...JSON.parse(swap(row.snapshot, id)), createdAt }) });
      for (const e of events) insert('events', Object.fromEntries(Object.entries(e).map(([k, v]) => [k, swap(v, id)])));
      for (const t of transactions) insert('transactions', Object.fromEntries(Object.entries(t).map(([k, v]) => [k, swap(v, id)])));
      insert('run_identity', { production_run_id: id, run_uid: crypto.randomUUID(), origin: 'new', created_at: createdAt });
    }
    db.exec('commit');
  }

  const results = [];
  for (const n of sizes) {
    grow(n);
    const ledger = open();
    if (ledger.listRuns().length !== n) throw new Error(`合成帳應有 ${n} 批`);
    const newest = ledger.latestRunId();
    const list = time(5, () => ledger.listRuns()), latest = time(50, () => ledger.latestRunId()), detail = time(50, () => ledger.getRun(newest));
    const status = time(50, () => ledger.status());
    const restores = [];
    for (let i = 0; i < 6; i++) {
      const calls = {}, source = ledgerClient(ledger);
      const api = Object.fromEntries(Object.entries(source).map(([name, fn]) => [name, (...args) => { calls[name] = (calls[name] ?? 0) + 1; return fn(...args); }]));
      const driver = createProductionDriver({ api, now: () => 0 });
      const delay = monitorEventLoopDelay({ resolution: 1 });
      delay.enable();
      await new Promise(r => setTimeout(r, 10)); // 監測的第一次取樣只記起點，先讓它取過，接回時卡住才量得到
      const t0 = performance.now();
      await driver.restore();
      const ms = performance.now() - t0;
      await new Promise(r => setTimeout(r, 50)); // 接回後不等待的讀取（歷史清單）也算進來
      delay.disable();
      if (driver.batch?.run.id !== newest) throw new Error(`接回的是 ${driver.batch?.run.id}，不是最新的 ${newest}`);
      if (i) restores.push({ ms, calls, runsRead: (calls.list ?? 0) * n + (calls.get ?? 0), loopMaxMs: delay.max / 1e6 });
    }
    const restore = { median: round(median(restores.map(r => r.ms))), min: round(Math.min(...restores.map(r => r.ms))),
      max: round(Math.max(...restores.map(r => r.ms))), n: restores.length, calls: restores[0].calls,
      runsRead: restores[0].runsRead, loopMaxMs: round(median(restores.map(r => r.loopMaxMs))),
      sameCalls: restores.every(r => JSON.stringify(r.calls) === JSON.stringify(restores[0].calls)) };
    results.push({ batches: n, list, latest, detail, status, restore });
    console.log(`${String(n).padStart(3)} 批　清單 ${list.median} ms（${list.min}～${list.max}）　最新 ${latest.median} ms　單批 ${detail.median} ms　未決計數 ${status.median} ms　`
      + `接回 ${restore.median} ms，讀 ${restore.runsRead} 批，呼叫 ${JSON.stringify(restore.calls)}，事件迴圈最大延遲 ${restore.loopMaxMs} ms`);
  }
  db.close();

  const git = args => { try { return execFileSync('git', args, { encoding: 'utf8' }).trim(); } catch { return null; } };
  const report = { tool: 'p8-ledger-bench', sha: git(['rev-parse', 'HEAD']), dirty: Boolean(git(['status', '--porcelain', '--', 'src', 'services', 'server', 'tools'])),
    node: process.version, platform: `${process.platform} ${process.arch}`, cpu: cpus()[0]?.model, seed: { run: seed.id,
      events: seedView.events.length, transactions: seedView.transactions.length }, results };
  writeFileSync(join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(`報告：${join(out, 'report.json')}`);
} finally {
  for (const x of opened) try { x.close(); } catch {}
  rmSync(dir, { recursive: true, force: true });
}
