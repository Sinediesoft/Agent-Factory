// 監控子畫面（P4-4，D3）：框位、讀值、信心值與燈號來自送去辨識的那張截圖的讀值。
// 讀值是 Vision 解碼器讀 fixture 的真結果（PM6、20261220），事件照批次帳 recognition.completed 的形狀。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { judge, pieceCode } from '../src/recognition.js';
import { captureUrl, latestAt, overlayModel } from '../src/vision-overlay.js';
import { pieceHistory } from '../src/production-board.js';
import { createDecoder } from '../services/vision/decode.js';
import { decodePng } from '../services/vision/png.js';

const decoder = await createDecoder();
const readFixture = async name => decoder.read(decodePng(readFileSync(new URL(`./fixtures/vision/${name}`, import.meta.url))));
const RUN = { id: 'prod-20261220-007', recipeCode: 'PM6', date: '20261220', settings: { thresholds: { datamatrix: 0.8, ocr: 0.7 } } };
const OP = { id: 'P03-GRIND-02', piece: 'P03', step: 'GRIND', station: 'G1', start: 10, end: 20 };

let seq = 0;
function event(reading, { attempt = 1, op = OP, run = RUN, degrade = null } = {}) {
  const id = `${run.id}:${op.id}:recognition:${attempt}`;
  const { result, reason } = judge(reading, { code: run.recipeCode, piece: op.piece, date: run.date });
  return { type: 'recognition.completed', event_id: id, seq: ++seq, operation_id: op.id, station: op.station, step: op.step,
    attempt, expected_piece: op.piece, result, ...(reason && { reason }),
    reading: { ...reading, capture: { id, width: 640, height: 480, degrade } } };
}
const viewOf = (events, run = RUN, ops = [OP]) => ({
  run: { ...run, revisions: [{ revision: 1, operations: ops }] },
  state: { revision: 1, tick: 30, status: 'stopped', done: [], isolated: [],
    operations: Object.fromEntries(ops.map(op => [op.id, { recognitions: events.filter(e => e.operation_id === op.id), trackIn: false, trackOut: false, replaced: false }])) },
  transactions: [], events,
});

test('a matched read draws the DataMatrix quad and the serial box where the decoder found them, both green', async () => {
  const reading = await readFixture('C-slash-P03-GRIND-01.png'), e = event(reading);
  const m = overlayModel(viewOf([e]), 'G1');
  assert.equal(m.light, 'match');
  assert.equal(m.image.src, `/vision/captures/${RUN.id}/${encodeURIComponent(e.event_id)}`);
  assert.equal(m.image.rawSrc, null, '沒套劣化就只有一張');
  const [dm, ocr] = m.marks;
  const q = reading.datamatrix.box;
  assert.deepEqual(dm.points, [[q.topLeft.x, q.topLeft.y], [q.topRight.x, q.topRight.y], [q.bottomRight.x, q.bottomRight.y], [q.bottomLeft.x, q.bottomLeft.y]]);
  const b = reading.ocr.box;
  assert.deepEqual(ocr.points, [[b.x, b.y], [b.x + b.width, b.y], [b.x + b.width, b.y + b.height], [b.x, b.y + b.height]]);
  assert.deepEqual([dm.tone, ocr.tone], ['match', 'match']);
  assert.match(dm.label, /^微碼 P03 \d+%$/);
  assert.match(ocr.label, /^P03 \d+%$/);
  assert.ok(m.lines[0].includes(pieceCode('PM6', 'P03', '20261220')));
});

test('a swapped piece read as P04 lights red on both boxes; a confused PO3 serial lights orange on the serial only', async () => {
  const clean = await readFixture('C-slash-P03-GRIND-01.png');
  const p04 = { datamatrix: { ...clean.datamatrix, text: pieceCode('PM6', 'P04', '20261220') }, ocr: { ...clean.ocr, text: 'P04' } };
  const swapped = overlayModel(viewOf([event(p04)]), 'G1');
  assert.equal(swapped.light, 'mismatch');
  assert.deepEqual(swapped.marks.map(m => m.tone), ['mismatch', 'mismatch']);
  assert.match(swapped.caption, /應為 P03 · 錯件/);
  assert.ok(swapped.marks.every(m => m.label.includes('P04')));

  const confused = overlayModel(viewOf([event(await readFixture('C-slash-PO3-CNC-L01.png'))]), 'G1');
  assert.equal(confused.light, 'warn');
  assert.deepEqual(confused.marks.map(m => [m.field, m.tone]), [['datamatrix', 'match'], ['ocr', 'warn']]);
  assert.match(confused.caption, /讀不到（字元）/);
});

test('a degraded capture links the raw image too, and low confidence lights the DataMatrix orange', async () => {
  const clean = await readFixture('C-slash-P03-GRIND-01.png');
  const glare = { ...clean, datamatrix: { ...clean.datamatrix, confidence: 0.43 } };
  const e = event(glare, { degrade: { seed: 1, ops: [{ kind: 'glare', target: 'datamatrix' }] } });
  const m = overlayModel(viewOf([e]), 'G1');
  assert.equal(m.light, 'warn');
  assert.equal(m.image.rawSrc, `${m.image.src}?raw=1`);
  assert.deepEqual(m.marks.map(x => x.tone), ['warn', 'match']);
  assert.match(m.marks[0].label, /43%/);
  // 履歷：同一筆讀值的截圖網址與框跟子畫面一樣，有劣化時多一張原圖
  const [h] = pieceHistory(viewOf([e]), 'P03');
  assert.deepEqual(h.readings[0].captures, { id: e.event_id, sent: m.image.src, raw: m.image.rawSrc,
    width: m.image.width, height: m.image.height, marks: m.marks });
});

test('the latest read at the monitored station wins; reading in progress there shows grey; a read without a capture says why', async () => {
  const clean = await readFixture('C-slash-P03-GRIND-01.png');
  const unread = { datamatrix: { text: null, confidence: 0 }, ocr: { text: null, confidence: 0 }, timeout: true };
  const first = event(unread), second = event(clean, { attempt: 2 });
  const view = viewOf([first, second]);
  assert.equal(latestAt(view, 'G1'), second);
  assert.equal(overlayModel(view, 'G1').light, 'match');
  const busy = overlayModel(view, 'G1', { operation_id: OP.id, station: 'G1', attempt: 3 });
  assert.equal(busy.light, 'pending');
  assert.match(busy.caption, /辨識中 P03-GRIND-02，第 3 次/);
  assert.equal(busy.image.src, overlayModel(view, 'G1').image.src, '等結果時留著上一張');
  assert.equal(overlayModel(view, 'G1', { operation_id: 'x', station: 'C1', attempt: 1 }).light, 'match', '別台在讀不影響');

  const noShot = { ...event(unread, { attempt: 3 }), reading: unread };
  const m = overlayModel(viewOf([first, second, noShot]), 'G1');
  assert.equal(m.image, null, '不留舊圖');
  assert.equal(m.light, 'warn');
  assert.ok(m.lines.includes('讀值逾時，沒有截圖'));
});

test('a new batch or another machine has no capture yet: the picture is empty, nothing from the old batch is kept', async () => {
  const clean = await readFixture('C-slash-P03-GRIND-01.png');
  const old = viewOf([event(clean)]);
  assert.ok(overlayModel(old, 'G1').image);
  assert.deepEqual(overlayModel(old, 'C1'), { light: null, caption: '這一批在這台還沒辨識', lines: [], image: null, marks: [] });
  const next = viewOf([], { ...RUN, id: 'prod-20261220-008' });
  assert.equal(overlayModel(next, 'G1').image, null);
  assert.equal(overlayModel(null, 'G1'), null, '沒有批次就不顯示子畫面');
  assert.equal(captureUrl('a b', 'x:y'), '/vision/captures/a%20b/x%3Ay');
});
