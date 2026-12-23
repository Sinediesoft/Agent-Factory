// P8-1C：批次模擬與工件標記貼圖的快取上限。閒置的有上限，使用中與等待中的不淘汰，未命中從快照重算，晚到的舊結果不寫回。
import assert from 'node:assert/strict';
import test from 'node:test';
import { ORDERS } from '../src/config.js';
import { defaultResources, restoreFactoryLayout } from '../src/factory-layout.js';
import { runLayout } from '../src/plan-state.js';
import { operationsOf } from '../src/production-run.js';
import { createResourceCache } from '../src/scene/resource-cache.js';
import { markOf } from '../src/workpiece-marking.js';

const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

test('60 switches between batch revisions keep at most 4 idle simulations, never drop one in use, and recompute the same schedule', () => {
  const layout = restoreFactoryLayout(null), orders = Object.keys(ORDERS);
  // 12 個批次版本（3 張訂單 × 4 個假批次），每個都從快照的布局重算
  const runs = Array.from({ length: 12 }, (_, i) => ({ id: `prod-${i}`, orderId: orders[i % 3] }));
  const released = [];
  let builds = 0;
  const live = new Set(['prod-0:1']); // 現場批次（相機綁定用初版也是它）
  const cache = createResourceCache({ limit: 4, pinned: key => live.has(key), release: (_, key) => released.push(key),
    build: (key, run) => { builds++; return runLayout(layout, run.orderId, defaultResources()); } });
  const first = {};
  for (let i = 0; i < 60; i++) {
    const run = runs[(i * 7) % runs.length], key = `${run.id}:1`;
    const out = cache.get(key, run);
    first[key] ??= JSON.stringify(operationsOf(out.run));
    assert.equal(JSON.stringify(operationsOf(out.run)), first[key], '重算出的工序跟第一次相同');
    const { idle, pinned, pending } = cache.stats();
    assert.ok(idle <= 4, `第 ${i} 次切換閒置 ${idle} 份`);
    assert.equal(pending, 0);
    if (key === 'prod-0:1') assert.equal(pinned, 1);
  }
  assert.ok(!released.includes('prod-0:1'), '使用中的現場版不淘汰');
  assert.ok(builds > 12, '淘汰過的版本會重算');
  const kept = cache.get('prod-0:1', runs[0]);
  assert.equal(cache.get('prod-0:1', runs[0]), kept, '使用中的回同一份，畫面不會以為換了時刻表');
  // 現場批次換掉之後，舊的變成閒置；取像頁的上限是 0，換批後不留舊批
  live.clear();
  const capture = createResourceCache({ limit: 0, pinned: key => live.has(key), build: (key, run) => runLayout(layout, run.orderId, defaultResources()) });
  live.add('prod-1:1');
  capture.get('prod-1:1', runs[1]);
  live.clear(); live.add('prod-2:1');
  capture.get('prod-2:1', runs[2]);
  assert.deepEqual(capture.stats(), { size: 1, pending: 0, pinned: 1, idle: 0 });
});

test('more than 32 mark textures keep at most 32 idle, release only idle ones, and leave no pending work behind', async () => {
  const marks = Array.from({ length: 50 }, (_, i) => markOf({ recipeCode: 'PHONE-MOLD-6', date: `202612${String(1 + (i % 28)).padStart(2, '0')}`, piece: `P${String(1 + (i % 6)).padStart(2, '0')}` }));
  const keys = [...new Set(marks.map(m => m.key))];
  assert.ok(keys.length > 32, `不同的貼圖鍵 ${keys.length} 個`);
  const onMesh = new Set(keys.slice(0, 6)); // 6 件工件頂面正在用的
  const disposed = new Set();
  const cache = createResourceCache({ limit: 32, pinned: key => onMesh.has(key),
    release: (texture, key) => { texture.disposed = true; disposed.add(key); },
    build: async key => ({ key, disposed: false }) });
  for (const key of keys) {
    assert.equal(cache.get(key), null, '貼圖先回 null，畫好才有');
    await cache.load(key);
  }
  const stats = cache.stats();
  assert.deepEqual([stats.idle, stats.pinned, stats.pending], [32, 6, 0]);
  assert.equal(disposed.size, keys.length - 38);
  for (const key of onMesh) assert.equal(cache.get(key).disposed, false, '材質還在用的貼圖不釋放');
  // 被淘汰的鍵再要一次：重畫一張，序號與內容跟原來相同
  const gone = [...disposed][0];
  const again = await cache.load(gone);
  assert.deepEqual([again.key, again.disposed], [gone, false]);
});

test('a texture that finishes after its cache was cleared is released, not written back over the newer one', async () => {
  const slow = deferred(), made = [], released = [];
  let call = 0;
  const cache = createResourceCache({ limit: 32, release: texture => released.push(texture),
    build: key => { const texture = { key, n: ++call }; made.push(texture); return call === 1 ? slow.promise.then(() => texture) : texture; } });
  const late = cache.load('A|1');
  cache.clear(); // 換批：舊的貼圖都不要了
  const fresh = await cache.load('A|1');
  slow.resolve();
  assert.equal(await late, null, '晚到的結果不交給呼叫端');
  assert.equal(cache.get('A|1'), fresh, '新的那張沒被覆蓋');
  assert.deepEqual(released, [made[0]]);
  assert.deepEqual(cache.stats(), { size: 1, pending: 0, pinned: 0, idle: 1 });
});

test('a failed texture is remembered as missing, takes an idle slot, and is retried after it is evicted', async () => {
  let fail = true, builds = 0;
  const cache = createResourceCache({ limit: 1, build: async () => { builds++; if (fail) throw new Error('字型沒載入'); return 'ok'; } });
  assert.equal(await cache.load('A|1'), null);
  assert.equal(await cache.load('A|1'), null, '同一次失敗不重試');
  fail = false;
  await cache.load('B|1'); // 擠掉 A
  assert.equal(await cache.load('A|1'), 'ok');
  assert.equal(builds, 3);
});

test('textures still being drawn are never evicted, even when more are waiting than the idle limit allows', async () => {
  const waits = { A: deferred(), B: deferred(), C: deferred() }, released = [];
  const cache = createResourceCache({ limit: 1, release: (_, key) => released.push(key), build: key => waits[key].promise.then(() => `tex-${key}`) });
  const loads = ['A', 'B', 'C'].map(key => cache.load(key));
  assert.deepEqual(cache.stats(), { size: 3, pending: 3, pinned: 0, idle: 0 });
  for (const key of ['A', 'B', 'C']) waits[key].resolve();
  assert.deepEqual(await Promise.all(loads), ['tex-A', 'tex-B', 'tex-C'], '每個等的人都拿到自己的貼圖');
  assert.deepEqual([released, cache.stats().idle, cache.stats().pending], [['A', 'B'], 1, 0], '畫好之後才當閒置淘汰');
});
