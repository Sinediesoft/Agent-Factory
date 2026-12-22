// P6-3 公開實拍的讀碼與計分。照片只留在本機，這裡用 fixtures 的合成圖拼出一圖多碼；匯入（Python）的測試在 services/datagen/test_photos.py
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PHOTOS, assertReadable, mergeReads, readAll, scoreGroup, scorePhoto, summarize } from '../services/datagen/photos.mjs';
import { createDecoder } from '../services/vision/decode.js';
import { decodePng } from '../services/vision/png.js';

const image = name => decodePng(readFileSync(new URL(`./fixtures/vision/synthetic/${name}.png`, import.meta.url)));
function stack(...images) {
  const width = Math.max(...images.map(i => i.width)), height = images.reduce((n, i) => n + i.height, 0), data = new Uint8ClampedArray(width * height * 4).fill(255);
  let y = 0;
  for (const im of images) { for (let r = 0; r < im.height; r++) data.set(im.data.subarray(r * im.width * 4, (r + 1) * im.width * 4), (y + r) * width * 4); y += im.height; }
  return { width, height, data };
}
const quad = (x, y, s = 100) => ({ topLeft: { x, y }, topRight: { x: x + s, y }, bottomRight: { x: x + s, y: y + s }, bottomLeft: { x, y: y + s } });

test('every code in one photo is read, and two parts with the same content count separately', async () => {
  const decoder = await createDecoder(), p71 = image('P71-solid'), photo = stack(p71, image('P00-dot'), p71);
  const texts = (await readAll(photo)).map(r => r.text), truth = ['PM6-P71-20260903-X', 'PM6-P71-20260903-X', 'SP3-P00-20260212-R'];
  assert.deepEqual([...texts].sort(), truth);
  assert.deepEqual(scorePhoto(truth, texts), { codes: truth.map(code => ({ code, read: true })), misreads: [], extra: 0 });
  // 生產時仍只回一個
  assert.equal(typeof (await decoder.read(photo)).datamatrix.text, 'string');
});

test('one place read twice is one code, but different contents at one place are both kept', () => {
  const read = (text, x, y) => ({ text, box: quad(x, y) });
  assert.equal(mergeReads([read('A', 0, 0), read('A', 5, 3)]).length, 1);
  assert.equal(mergeReads([read('A', 0, 0), read('A', 300, 0)]).length, 2);
  assert.equal(mergeReads([read('A', 0, 0), read('B', 5, 3)]).length, 2);
});

test('misses, misreads and surplus reads are scored apart', () => {
  assert.deepEqual(scorePhoto(['A', 'A', 'B'], ['A', 'X']), { codes: [{ code: 'A', read: true }, { code: 'A', read: false }, { code: 'B', read: false }], misreads: ['X'], extra: 0 });
  assert.deepEqual(scorePhoto(['A'], ['A', 'A']), { codes: [{ code: 'A', read: true }], misreads: [], extra: 1 });
  // 只忽略 GS1 的分隔字元，括號、大小寫都要相同
  assert.equal(scorePhoto(['21991725'], ['2199\x1d1725']).codes[0].read, true);
  assert.deepEqual(scorePhoto(['1726'], ['(17)26']).misreads, ['(17)26']);
  assert.deepEqual(scorePhoto(['ab'], ['AB']).misreads, ['AB']);
  assert.deepEqual(summarize([{ id: '1', clean: true, ...scorePhoto(['A'], ['A']) }, { id: '2', clean: false, ...scorePhoto(['A'], ['X']) }]),
    { images: 2, all: { k: 1, n: 2 }, clean: { k: 1, n: 1 }, hard: { k: 0, n: 1 }, misreads: [{ id: '2', text: 'X' }], extra: 0, contents: { missed: 1, n: 1 } });
});

test('acceptance photos cannot be decoded before the freeze, and incomplete or altered sets are refused', async () => {
  assert.throws(() => assertReadable('iphone-test', false), /凍結/);
  assert.throws(() => assertReadable('metal', false), /凍結/);
  assert.equal(assertReadable('iphone-dev', false).images, 101);
  assert.deepEqual([PHOTOS.long_side, ...Object.values(PHOTOS.groups).flatMap(g => [g.images, g.codes])], [1280, 101, 101, 199, 199, 16, 35]);
  const dir = mkdtempSync(join(tmpdir(), 'photos-')), png = readFileSync(new URL('./fixtures/vision/synthetic/P71-solid.png', import.meta.url));
  const save = images => writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ group: 'iphone-dev', images }));
  const row = i => ({ id: `${i}`, codes: ['A'], clean: true, image_sha256: createHash('sha256').update(png).digest('hex') });
  try {
    writeFileSync(join(dir, '0.png'), Buffer.concat([png, Buffer.from([0])]));
    save([row(0)]); await assert.rejects(scoreGroup(dir), /清單不完整/);
    save(Array.from({ length: 101 }, (_, i) => row(i))); await assert.rejects(scoreGroup(dir), /影像雜湊不符：0/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
