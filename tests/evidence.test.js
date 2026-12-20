// P4-5：驗收紀錄。用真的批次帳＋MockMes 跑一批，核帳、門檻與寫出的檔案；反向把實績改壞，核帳要抓到
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LIMITS, inventory, reconcile, switchProblems, verdicts } from '../src/evidence.js';
import { buildRound, writeRound } from '../src/evidence-server.js';
import { defaultResources } from '../src/factory-layout.js';
import { pieceCode } from '../src/recognition.js';
import { ended, frames, input, setup } from './production-harness.js';

async function finishedRun(t, orderId = 'SO-002') {
  const env = await setup(t);
  const d = env.driver();
  const run = await d.create({ ...input(orderId), resources: defaultResources() });
  await d.start();
  await frames(d, env.fake, { until: ended(d) });
  const view = env.ledger.getRun(run.id), records = [];
  for (const piece of new Set(view.run.revisions[0].operations.map(op => op.piece)))
    records.push(...(await env.ledger.callMes(run.id, 'get_genealogy', { piece })).records);
  return { env, run, view, records };
}

const check = (over = {}) => ({ runId: 'run-2', orderId: 'SO-002', revision: 1, quantity: 6, stations: ['CNC-L01', 'GRIND-01'],
  cameras: { runId: 'run-2', ready: true, stations: ['GRIND-01', 'CNC-L01'] }, mes: { published: 1 },
  board: { runId: 'run-2', orderId: 'SO-002', revision: 1, done: 0, recognitions: 0 },
  gantt: { heading: '批次 run-2 · SO-002 · 第 1 版', revision: 1, actual: 0 }, pip: { stale: 0 }, ...over });

test('reconcile: a normal batch has one recognition match, one track-in and one track-out per operation in both the ledger and MES', async t => {
  const { view, records } = await finishedRun(t);
  const r = reconcile(view, records);
  assert.deepEqual(r.totals, { operations: 18, recognized: 18, recognitions: 18, trackIn: 18, trackOut: 18, mesIn: 18, mesOut: 18,
    done: 6, quantity: 6 });
  assert.ok(Object.values(r.problems).every(p => !p.length), JSON.stringify(r.problems));
  assert.equal(r.ok, true);
});

test('reconcile: a missing MES record, a duplicate, an early clock and a reading from another batch are each caught', async t => {
  const { view, records } = await finishedRun(t);
  const [first] = records.filter(r => r.kind === 'track_in');
  // 反向 1：MES 少一筆進站＝漏站
  const missing = reconcile(view, records.filter(r => r !== first));
  assert.deepEqual([missing.problems.missing, missing.ok], [[first.operation_id], false]);
  // 反向 2：同一道 MES 記了兩筆進站＝重複報工
  const duplicate = reconcile(view, [...records, { ...first, event_id: `${first.event_id}:again` }]);
  assert.deepEqual(duplicate.problems.duplicate, [first.operation_id]);
  // 反向 3：進站確認前，帳上已經有更晚時刻的事件＝未確認先加工
  const events = view.events.map(e => ({ ...e })), trackIn = events.find(e => e.type === 'mes.track_in');
  const later = events.find(e => e.seq < trackIn.seq && e.type === 'recognition.completed');
  later.sim_tick = trackIn.sim_tick + 1;
  assert.deepEqual(reconcile({ ...view, events }, records).problems.early, [trackIn.operation_id]);
  // 反向 4：判一致的讀值是別批的標記（日期不同）＝跨批誤用
  const foreign = view.events.map(e => e.type === 'recognition.completed' && e.operation_id === first.operation_id
    ? { ...e, reading: { ...e.reading, datamatrix: { ...e.reading.datamatrix, text: pieceCode(view.run.recipeCode, e.expected_piece, '20261111') } } } : e);
  assert.equal(reconcile({ ...view, events: foreign }, records).problems.crossBatch.length, 1);
});

test('switchProblems: every screen must show the new batch at version 1 with nothing left from the old one', () => {
  assert.deepEqual(switchProblems(check()), []);
  assert.match(switchProblems(check({ board: { ...check().board, runId: 'run-1' } }))[0], /看板/);
  assert.match(switchProblems(check({ cameras: { runId: 'run-2', ready: true, stations: ['CNC-L01'] } }))[0], /相機清單/);
  assert.match(switchProblems(check({ gantt: { ...check().gantt, actual: 3 } }))[0], /殘留/);
  assert.match(switchProblems(check({ mes: { published: 0 } }))[0], /MES/);
  assert.deepEqual(switchProblems(null), ['沒有切單核對紀錄']);
});

test('the export writes the summary, the whole record, the ledger and MES records, and fails the items over their limits', async t => {
  const { env, run } = await finishedRun(t);
  const root = mkdtempSync(join(tmpdir(), 'evidence-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const changeover = { index: 1, from: 'SO-001', to: 'SO-002', initial: false, runId: run.id, confirms: 1,
    times: { planning: 60000, waiting: 2000, applying: 900, total: 60900, gross: 62900, ready: { layout: 0, cameras: 300, dispatched: 500, screens: 900 } },
    kept: ['CNC-L01'], ids: { removed: ['WIRE-01', 'EDM-01', 'CNC-FEAT-01', 'CNC-FIN-01'], added: [], moved: [], reattached: [] },
    retention: { kept: 3, of: 7 }, shared: ['rough', 'grind', 'cmm'], returned: [1, 2, 3, 4], deployed: [], stockDelta: [], motionSeconds: 6.2,
    switch: check({ runId: run.id, board: { ...check().board, runId: run.id }, gantt: { ...check().gantt, heading: `批次 ${run.id}` },
      cameras: { runId: run.id, ready: true, stations: ['CNC-L01', 'GRIND-01'] } }),
    stale: { progressChanges: 0, oldViewable: true } };
  const browser = { id: 'show-1', phase: 'finished', startedAt: new Date(0).toISOString(), settings: { planner: '工具腳本', rate: 600 },
    changeovers: [changeover], latency: { samples: { [run.id]: [12, 30, 480] } } };
  const built = await buildRound(env.ledger, browser, { root });
  const results = writeRound(join(root, 'show-1'), built);
  assert.ok(results.every(r => r.pass), results.filter(r => !r.pass).map(r => r.label).join('、'));
  for (const file of ['summary.md', 'evidence.json', `ledger/${run.id}.json`, `mes/${run.id}.json`]) assert.ok(existsSync(join(root, 'show-1', file)), file);
  const saved = JSON.parse(readFileSync(join(root, 'show-1', 'evidence.json'), 'utf8'));
  assert.deepEqual(saved.runs[0].reconciliation.totals.mesIn, 18);
  assert.deepEqual(saved.changeovers[0].inventory, inventory(env.ledger.getRun(run.id).run));
  assert.ok(saved.changeovers[0].layouts.after.some(m => m.id === 'CNC-L01'));
  assert.match(readFileSync(join(root, 'show-1', 'summary.md'), 'utf8'), /全部通過/);

  // 反向：套用至可生產超過 5 秒、延遲最大值超過 1 秒、遲到回應帶動當批，各自不通過
  const bad = { ...built.round, changeovers: [{ ...changeover, times: { ...changeover.times, applying: LIMITS.applyingMs + 1 },
    stale: { progressChanges: 1, oldViewable: true } }], latency: { ...built.round.latency, round: { count: 3, p95: 480, max: 1200 } } };
  const failed = verdicts(bad).filter(r => !r.pass).map(r => r.id).sort();
  assert.deepEqual(failed, ['c1.applying', 'c1.stale', 'latency.max']);
});
