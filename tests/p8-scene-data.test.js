// P8-2B：3D 要播的資料從 app.js 抽到 scene/scene-data.js，操作頁與取像頁共用。播哪一批、批次某一版的時刻表、動畫索引。
import assert from 'node:assert/strict';
import test from 'node:test';
import { restorePlan, runLayout } from '../src/plan-state.js';
import { newRun, operationsOf } from '../src/production-run.js';
import { BASELINE } from '../src/scenario-readings.js';
import { createBatchRuns, indexRun, sceneSource } from '../src/scene/scene-data.js';

const { applied } = restorePlan(null);
const shipped = runLayout(applied.layout, 'SO-001', applied.resources);
const batch = (status, extra = {}) => ({ run: { ...newRun({ id: 'prod-1', orderId: 'SO-001', date: '20261223', sim: shipped.run, scenario: BASELINE }),
  layout: applied.layout, resources: applied.resources, ...extra }, state: { status, revision: 1 } });

test('the scene plays a running or stopped batch always, and a finished one only while the draft is clean and nothing is being edited', () => {
  const cases = [
    [null, {}, null],
    [batch('running', { layout: undefined }), {}, null], // 舊批沒有布局快照：播不了，改播草稿
    [batch('ready'), {}, null],
    [batch('running'), { dirty: true, editing: true }, 'prod-1'],
    [batch('stopped'), { dirty: true }, 'prod-1'],
    [batch('completed'), {}, 'prod-1'],
    [batch('terminated'), {}, 'prod-1'],
    [batch('completed'), { dirty: true }, null],
    [batch('terminated'), { editing: true }, null],
  ];
  for (const [b, flags, want] of cases)
    assert.equal(sceneSource(b, { dirty: false, editing: false, ...flags }), want, `${b?.state.status ?? '沒有批次'} ${JSON.stringify(flags)}`);
});

test('a batch revision replays from its layout snapshot once, comes back from the cache, and says when the program now schedules differently', () => {
  const b = batch('running').run, inUse = [];
  const batchRun = createBatchRuns({ limit: 1, inUse: () => inUse });
  inUse.push([b.id, 1]);
  const first = batchRun(b, 1);
  assert.equal(first.recomputed, false);
  assert.deepEqual(operationsOf(first.run), b.revisions[0].operations);
  batchRun({ ...b, id: 'prod-2' }, 1);
  batchRun({ ...b, id: 'prod-3' }, 1); // 閒置兩份超過上限 1，淘汰 prod-2；prod-1 使用中，不淘汰
  assert.equal(batchRun(b, 1), first, '使用中的版本不重跑');
  inUse.length = 0;
  batchRun({ ...b, id: 'prod-4' }, 1); // prod-1 變成閒置，跟 prod-3 一起超過上限，都淘汰
  assert.notEqual(batchRun(b, 1), first, '淘汰後從快照重跑');
  const edited = { ...b, id: 'prod-5', revisions: [{ ...b.revisions[0], operations: b.revisions[0].operations.slice(1) }] };
  assert.equal(batchRun(edited, 1).recomputed, true, '紀錄的工序跟重跑的不同');
});

test('the animation index lists each machine’s own process spans, each turntable’s turns and a trial for every arm', () => {
  const { run } = shipped, { processSpans, turntableSpans, armTrials } = indexRun(run);
  assert.deepEqual(Object.keys(processSpans).sort(), Object.keys(run.config.stations).sort());
  for (const [id, spans] of Object.entries(processSpans)) {
    assert.ok(spans.length, `${id} 有加工`);
    assert.ok(spans.every(s => s.category === 'process' && s.station === id));
  }
  assert.ok(Object.values(turntableSpans).flat().every(s => s.category === 'turntable'));
  assert.deepEqual(Object.keys(armTrials).sort(), Object.keys(run.config.armStart).sort());
});
