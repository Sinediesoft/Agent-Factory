// Vision 服務（P4-2）：fixture 是 P4-0B 從瀏覽器 3D 辨識相機拍下的截圖（PM6、20261220，0 加斜線）。
// 檔名：{組}-slash-{表面字}-{機台}.png，jitter- 開頭的是相機抖動過的驗收集；FWO 是全形 Ｏ。
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ORDERS } from '../src/config.js';
import { factoryConfig, restoreFactoryLayout } from '../src/factory-layout.js';
import { operationsOf } from '../src/production-run.js';
import { judge, pieceCode } from '../src/recognition.js';
import { buildSimulation } from '../src/sim.js';
import { visionRoutes } from '../src/vision-server.js';
import { createDecoder } from '../services/vision/decode.js';
import { degrade } from '../services/vision/degrade.js';
import { decodePng } from '../services/vision/png.js';
import { createSerialReader, loadGlyphs, serialCrop } from '../services/vision/serial.js';
import { createVisionService } from '../services/vision/service.js';
import { createCaptureStore } from '../services/vision/store.js';

const DIR = new URL('./fixtures/vision/', import.meta.url);
const png = name => readFileSync(new URL(name, DIR));
const image = name => decodePng(png(name));
const FIXTURES = readdirSync(DIR).filter(f => f.endsWith('.png'));
const NORMAL = FIXTURES.filter(f => f.includes('-slash-P03-'));
const expected = piece => ({ code: 'PM6', piece, date: '20261220' });
const decoder = await createDecoder();

const op = operationsOf(buildSimulation(factoryConfig(restoreFactoryLayout(null), ORDERS['SO-001'])))
  .find(o => o.piece === 'P03' && o.step === 'GRIND');
const at = { step: op.step, piece: op.piece };
const runWith = (...inject) => ({ run: { id: 'prod-20261220-001', scenario: { name: 'test', seed: 3, inject }, revisions: [{ operations: [op] }] } });

function harness({ inject = [], decode = decoder, timeoutMs } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'vision-')), store = createCaptureStore(dir), loaded = runWith(...inject);
  const vision = createVisionService({ decoder: decode, store, runOf: id => id === loaded.run.id ? loaded : null, timeoutMs });
  const read = (attempt, file = 'C-slash-P03-GRIND-01.png') => vision.read({ runId: loaded.run.id, operationId: op.id, attempt, png: png(file) });
  return { dir, store, vision, read, close: () => rmSync(dir, { recursive: true, force: true }) };
}
const verdictOf = reading => judge(reading, expected('P03'));

test('every machine type reads the DataMatrix and the slashed-zero serial at L0', async () => {
  for (const type of ['CMM', 'CNC', 'EDM', 'GRIND', 'WIRE']) assert.ok(NORMAL.some(f => f.includes(`-${type}-`)), type);
  for (const file of NORMAL) {
    const r = await decoder.read(image(file));
    assert.equal(r.datamatrix.text, pieceCode('PM6', 'P03', '20261220'), file);
    assert.equal(r.datamatrix.size, '12x26');
    assert.ok(r.datamatrix.confidence >= 0.8 && r.ocr.confidence >= 0.7, `${file} ${r.datamatrix.confidence} ${r.ocr.confidence}`);
    assert.equal(r.ocr.text, 'P03', file);
    assert.equal(verdictOf(r).result, 'match', file);
    // 框位落在圖裡，字元在微碼上方（序號左上、微碼左下）
    assert.ok(r.ocr.box.y + r.ocr.box.height <= r.datamatrix.box.topLeft.y + 2, file);
    assert.ok(r.ocr.box.x >= 0 && r.ocr.box.y >= 0 && r.ocr.box.x + r.ocr.box.width <= 640);
  }
});

// P4-0B 反例：微碼與 MES 都是 P03，只有表面印成 PO3，必須攔下，不能讀成 P03
test('similar characters are read as printed and never pass as the expected serial', async () => {
  for (const file of FIXTURES.filter(f => f.includes('-PO3-'))) {
    const r = await decoder.read(image(file));
    assert.equal(r.ocr.text, 'PO3', file);
    assert.deepEqual(verdictOf(r), { result: 'unreadable', reason: 'ocr', read: { datamatrix: 'P03', ocr: null } }, file);
  }
  const i = await decoder.read(image('D-slash-P0I-GRIND-01.png')), b = await decoder.read(image('D-slash-P0B-WIRE-01.png'));
  assert.equal(i.ocr.text, 'P0I');
  assert.equal(judge(i, expected('P01')).result, 'unreadable');
  assert.equal(b.ocr.text, 'P0B');
  assert.equal(judge(b, expected('P08')).result, 'unreadable');
  const full = await decoder.read(image('D-slash-PFWO3-EDM-01.png'));
  assert.notEqual(verdictOf(full).result, 'match', `全形 Ｏ 讀成 ${full.ocr.text}`);
});

// P6-2：fixtures/vision/synthetic/ 前四張裁自 P6 開發集（合成影像，不是驗收集），P01-glare 是 P4-0B 的強反光圖
const synthetic = name => decoder.read(image(`synthetic/${name}.png`));

test('metal-textured parts read: nearly touching characters and dot-peened DataMatrix', async () => {
  for (const [file, code, piece, date] of [['P71-solid', 'PM6', 'P71', '20260903'], ['P44-solid', 'PM6', 'P44', '20260925'], ['P00-dot', 'SP3', 'P00', '20260212']]) {
    const r = await synthetic(file);
    assert.equal(judge(r, { code, piece, date }).result, 'match', `${file} ${r.datamatrix.text} ${r.ocr.text} ${r.ocr.confidence}`);
    // 原圖解得出就用原圖；點刻要靠前處理，並記下用了哪一種
    if (file === 'P71-solid') assert.equal(r.datamatrix.via, 'raw');
    if (file === 'P00-dot') assert.ok(r.datamatrix.via && r.datamatrix.via !== 'raw', r.datamatrix.via);
  }
});

test('a letter O on ground metal and a glare-damaged serial are not released', async () => {
  const o = await synthetic('PO8-solid');
  assert.equal(o.datamatrix.text, 'PM6-P08-20260617-5');
  assert.notEqual(judge(o, { code: 'PM6', piece: 'P08', date: '20260617' }).result, 'match', `讀成 ${o.ocr.text} ${o.ocr.confidence}`);
  // 反光讓 P01 看起來像 P91，領先第二名的幅度很小，信心值必須低於 0.7
  const g = await synthetic('P01-glare');
  assert.ok(g.ocr.text === 'P01' || g.ocr.confidence < 0.7, `讀成 ${g.ocr.text} ${g.ocr.confidence}`);
});

test('reverse: with the 0 and O templates swapped the PO3 case would pass as P03', async () => {
  const { glyphs } = loadGlyphs(), swapped = createSerialReader({ ...glyphs, 0: glyphs.O, O: glyphs[0] });
  const im = image('C-slash-PO3-CNC-L01.png'), clean = await decoder.read(im);
  const wrong = swapped.readCrop(serialCrop(im, clean.datamatrix.box).image);
  assert.equal(wrong.text, 'P03');
  assert.equal(verdictOf({ ...clean, ocr: wrong }).result, 'match');
});

test('scenario injections degrade the capture so that judge gives the expected result, and a reread succeeds', async () => {
  const cases = [
    [{ kind: 'unreadable', times: 3 }, ['unreadable', 'unreadable', 'unreadable', 'match'], 'both'],
    [{ kind: 'unreadable', target: 'datamatrix' }, ['unreadable', 'match'], 'datamatrix'], // 退回整張圖找字，字元照樣讀到
    [{ kind: 'unreadable', target: 'ocr' }, ['unreadable', 'match'], 'ocr'],
    [{ kind: 'low_confidence' }, ['low_confidence', 'match'], 'datamatrix'],
  ];
  for (const [injection, results, reason] of cases) {
    const h = harness({ inject: [{ at, ...injection }] });
    try {
      const readings = [];
      for (let n = 1; n <= results.length; n++) readings.push((await h.read(n)).reading);
      assert.deepEqual(readings.map(r => verdictOf(r).result), results, injection.kind);
      assert.equal(verdictOf(readings[0]).reason, reason, `${injection.kind} ${injection.target}`);
      assert.ok(readings[0].capture.degrade && !readings.at(-1).capture.degrade);
      if (injection.kind === 'low_confidence') {
        assert.equal(readings[0].datamatrix.text, pieceCode('PM6', 'P03', '20261220'), '反光後還解得出');
        assert.ok(readings[0].datamatrix.confidence < 0.8 && readings[0].ocr.confidence >= 0.7);
      }
    } finally { h.close(); }
  }
});

test('the same seed degrades the same way, and a different seed differently', async () => {
  const im = image('C-slash-P03-CNC-L01.png'), clean = await decoder.read(im), ops = [{ kind: 'glare', target: 'datamatrix' }];
  const a = degrade(im, { seed: 11, ops }, clean), b = degrade(im, { seed: 11, ops }, clean), c = degrade(im, { seed: 12, ops }, clean);
  assert.deepEqual(a.data, b.data);
  assert.notDeepEqual(a.data, c.data);
  assert.notDeepEqual(a.data, im.data, '原圖不被改到');
  const untimed = ({ timing, ...r }) => r;
  assert.deepEqual(untimed(await decoder.read(a)), untimed(await decoder.read(b)));
});

test('reverse: a decoder that always reports full confidence makes the low-confidence case pass', async () => {
  const overconfident = { ...decoder, read: async im => { const r = await decoder.read(im); return { ...r, datamatrix: { ...r.datamatrix, confidence: 1 } }; } };
  const h = harness({ inject: [{ at, kind: 'low_confidence' }], decode: overconfident });
  try {
    assert.equal(verdictOf((await h.read(1)).reading).result, 'match');
  } finally { h.close(); }
});

test('a capture is stored once: the same recognition ID returns the original reading without decoding again', async () => {
  let calls = 0;
  const counting = { ...decoder, read: im => { calls++; return decoder.read(im); } };
  const h = harness({ inject: [{ at, kind: 'unreadable', target: 'ocr' }], decode: counting });
  try {
    const [first, again] = await Promise.all([h.read(1), h.read(1)]);
    assert.equal(calls, 2, '乾淨圖找位置一次、劣化後再讀一次');
    assert.deepEqual(again, first);
    const replay = await h.read(1, 'C-slash-PO3-CNC-L01.png');
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.reading, first.reading);
    assert.equal(calls, 2);
    const id = `prod-20261220-001:${op.id}:recognition:1`;
    assert.equal(first.reading.capture.id, id);
    assert.deepEqual(h.store.png('prod-20261220-001', id, { raw: true }), png('C-slash-P03-GRIND-01.png'));
    assert.notDeepEqual(h.store.png('prod-20261220-001', id), png('C-slash-P03-GRIND-01.png'), '送去辨識的是劣化後的圖');
  } finally { h.close(); }
});

test('a decode slower than the timeout reads as unreadable without holding up other requests', async () => {
  let calls = 0; // 第一次解碼卡 300 毫秒
  const slow = { ...decoder, read: async im => { if (calls++ === 0) await new Promise(r => setTimeout(r, 300)); return decoder.read(im); } };
  const h = harness({ decode: slow, timeoutMs: 80 });
  try {
    const started = performance.now(), order = [];
    const late = h.read(1).then(r => { order.push('late'); return r; });
    const quick = h.read(2).then(r => { order.push('quick'); return r; });
    const [a, b] = await Promise.all([late, quick]);
    assert.deepEqual(order, ['quick', 'late']);
    assert.ok(performance.now() - started < 250, '逾時就回，不等慢的解完');
    assert.equal(a.reading.timeout, true);
    assert.deepEqual(verdictOf(a.reading), { result: 'unreadable', reason: 'both', read: { datamatrix: null, ocr: null } });
    assert.equal(verdictOf(b.reading).result, 'match');
  } finally { h.close(); }
});

// 辨識延遲（P4-4，11.5.3 第 3 點）：前 times 次晚回，延遲算在逾時裡
test('a vision_delay injection holds the reply back for its attempts, and a delay past the timeout reads as unreadable', async () => {
  const slow = harness({ inject: [{ kind: 'vision_delay', at, times: 1, delay_ms: 150 }], timeoutMs: 1000 });
  try {
    let started = performance.now();
    const first = await slow.read(1);
    assert.ok(performance.now() - started >= 140, '第 1 次晚回');
    assert.equal(first.reading.timing.delay, 150);
    assert.equal(verdictOf(first.reading).result, 'match', '延遲不改讀值');
    started = performance.now();
    const second = await slow.read(2);
    assert.ok(performance.now() - started < 140, '第 2 次照常');
    assert.equal(second.reading.timing.delay, undefined);
  } finally { slow.close(); }
  const over = harness({ inject: [{ kind: 'vision_delay', at, times: 1, delay_ms: 300 }], timeoutMs: 80 });
  try {
    const r = await over.read(1);
    assert.equal(r.reading.timeout, true);
    assert.equal(verdictOf(r.reading).result, 'unreadable');
  } finally { over.close(); }
});

test('the /vision routes read a PNG, serve the capture back and report status', async () => {
  const h = harness();
  const server = createServer(visionRoutes({ vision: Promise.resolve(h.vision), store: h.store })).listen(0);
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/vision`;
  try {
    const status = await (await fetch(`${base}/status`)).json();
    assert.equal(status.ready, true);
    assert.match(status.decoder, /^zxing-wasm \d/);
    assert.match(status.glyphs, /^[0-9a-f]{12}$/);
    const post = (query, body = png('C-slash-P03-GRIND-01.png')) => fetch(`${base}/read?${query}`, { method: 'POST', body });
    const ok = await post(`run=prod-20261220-001&operation=${op.id}&attempt=1`);
    assert.equal(ok.status, 200);
    const { reading } = await ok.json();
    assert.equal(verdictOf(reading).result, 'match');
    const back = await fetch(`${base}/captures/prod-20261220-001/${encodeURIComponent(reading.capture.id)}`);
    assert.equal(back.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await back.arrayBuffer()), png('C-slash-P03-GRIND-01.png'));
    assert.equal((await post(`run=prod-20261220-001&operation=nope&attempt=1`)).status, 404);
    assert.equal((await post(`run=prod-20261220-001&operation=${op.id}&attempt=0`)).status, 400);
    assert.equal((await post(`run=prod-20261220-001&operation=${op.id}&attempt=2`, Buffer.from('not png'))).status, 400);
    assert.equal((await fetch(`${base}/captures/prod-20261220-001/missing`)).status, 404);
  } finally {
    server.close();
    h.close();
  }
});
