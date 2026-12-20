// 辨識相機姿態、截圖像素與 Vision 讀值的接線（計畫 P4-3）。渲染本身要 WebGL，在瀏覽器驗
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixturePosition } from '../src/cnc-front-transfer.js';
import { factoryConfig, restoreFactoryLayout } from '../src/factory-layout.js';
import { ORDERS } from '../src/config.js';
import { CAPTURE, blankShot, capturePose, toImagePixels, visionReader } from '../src/vision-capture.js';

const stations = factoryConfig(restoreFactoryLayout(null), ORDERS['SO-001']).stations;
const close = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 1e-9);

test('every capture camera sits 0.45 above the centre of the piece on its fixture and looks straight down', () => {
  for (const scale of [1, 1.1, 2]) for (const [id, station] of Object.entries(stations)) {
    const pose = capturePose(station, scale), [x, y, z] = fixturePosition(station);
    assert.ok(close(pose.target, [x * scale, (y + 0.09) * scale, z * scale]), `${id} 對準工件頂面中心`);
    assert.ok(close(pose.position, [pose.target[0], pose.target[1] + CAPTURE.lift * scale, pose.target[2]]), `${id} 正上方`);
    assert.ok(pose.far > CAPTURE.lift * scale, '頂面在可視範圍內');
  }
});

test('the capture camera turns with its machine so the serial reads upright: up is the piece\'s local -Z', () => {
  // 工件 rotation.y＝機台 yaw＋π/2；局部 −Z 轉到世界是 (−sin(yaw+π/2), 0, −cos(yaw+π/2))＝(−cos yaw, 0, sin yaw)
  for (const yaw of [0, Math.PI / 2, Math.PI, -Math.PI / 2, 0.3]) {
    const station = { ...Object.values(stations)[0], yaw }, r = yaw + Math.PI / 2;
    assert.ok(close(capturePose(station).up, [-Math.sin(r), 0, -Math.cos(r)]), `yaw ${yaw}`);
  }
});

test('pixels read back from the render target are flipped top-down and converted from linear to sRGB', () => {
  // 2×2：WebGL 讀回第一列是畫面最下面
  const linear = new Uint8Array([0, 0, 0, 9, 255, 255, 255, 9, 128, 128, 128, 9, 1, 2, 3, 9]);
  const out = toImagePixels(linear, 2, 2);
  assert.deepEqual([...out.slice(0, 4)], [188, 188, 188, 255], '中灰 128 轉 sRGB 是 188');
  assert.deepEqual([...out.slice(8, 12)], [0, 0, 0, 255], '讀回的第一列變成最後一列');
  assert.deepEqual([...out.slice(12, 16)], [255, 255, 255, 255]);
  assert.equal(blankShot(out), false);
  assert.equal(blankShot(new Uint8ClampedArray(16).fill(40)), true, '整張同色是試拍失敗');
});

test('the vision reader posts this attempt\'s PNG for its run and operation and returns the service\'s reading with capture timing', async () => {
  const png = new Uint8Array([137, 80, 78, 71]), sent = [];
  const reading = { datamatrix: { text: 'PM6-P03-20261220-1', confidence: 1 }, ocr: { text: 'P03', confidence: 0.9 },
    capture: { id: 'run-1:op-7:recognition:2' }, timing: { png: 4, datamatrix: 1, ocr: 3, total: 9 } };
  const read = visionReader({ capture: async request => ({ png, timing: { render: 9, encode: 7, piece: request.operation.piece } }),
    fetch: async (url, init) => { sent.push({ url, init }); return { status: 200, json: async () => ({ ok: true, reading }) }; } });
  const out = await read({ run: { id: 'run-1' }, operation: { id: 'op-7', piece: 'P03' }, attempt: 2, tick: 100, replaced: false });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, '/vision/read?run=run-1&operation=op-7&attempt=2');
  assert.equal(sent[0].init.method, 'POST');
  assert.equal(sent[0].init.body, png);
  assert.deepEqual(out.datamatrix, reading.datamatrix);
  assert.equal(out.capture.id, 'run-1:op-7:recognition:2');
  assert.deepEqual([out.timing.render, out.timing.encode, out.timing.total], [9, 7, 9]);
  assert.ok(out.timing.roundTrip >= 0);

  const refused = visionReader({ capture: async () => ({ png, timing: {} }),
    fetch: async () => ({ status: 404, json: async () => ({ ok: false, code: 'not_found', message: '沒有批次 run-9' }) }) });
  await assert.rejects(refused({ run: { id: 'run-9' }, operation: { id: 'op-1' }, attempt: 1 }), /Vision 服務：沒有批次 run-9/);
  const garbled = visionReader({ capture: async () => ({ png, timing: {} }),
    fetch: async () => ({ status: 502, json: async () => { throw new SyntaxError('bad'); } }) });
  await assert.rejects(garbled({ run: { id: 'r' }, operation: { id: 'o' }, attempt: 1 }), /HTTP 502/);
});
