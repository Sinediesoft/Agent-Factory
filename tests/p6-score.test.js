// P6-4 計分、報告與凍結（計畫 T08、T09）。用手算的小樣本，不需要影像集、照片或 Python
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pieceCode } from '../src/recognition.js';
import { ACCEPT_PHOTOS, FREEZE, ROOT, assertFrozen, changedFiles, frozenFiles, makeFreeze, photoManifest, sha256 } from '../services/datagen/freeze.mjs';
import { scorePhoto } from '../services/datagen/photos.mjs';
import { entries } from '../services/datagen/plan.mjs';
import { buildReport } from '../services/datagen/report.mjs';
import { assertMayRun, checkManifest, readImage } from '../services/datagen/run.mjs';
import { interval, scoreOcr, scoreSynthetic, wrongDispatch, zeroUpper } from '../services/datagen/score.mjs';
import { encodePng } from '../services/vision/png.js';

const row = (id, { kind = 'normal', level = 'L0', piece = 'P03', serial = piece, dm, ocr, conf = 1 } = {}) => {
  const code = pieceCode('PM6', piece, '20260101');
  return { id: `t-${kind}-${level}-${id}`, kind, level, style: 'solid', material: 'edm', recipe: 'PM6', piece, date: '20260101', code, serial, seed: 7, ms: 10,
    reading: { datamatrix: { text: dm === undefined ? code : dm, confidence: conf }, ocr: { text: ocr === undefined ? serial : ocr, confidence: conf } } };
};
// 五張正常、三張反例。手算：微碼 L0～L2 是 4 張對 3 張，序號 4 張對 2 張，正確派工放行 1 張
const ROWS = [
  row('ok'),
  row('miss', { dm: null }),
  row('wrong-text', { ocr: 'P08' }),
  row('missed-serial', { ocr: null }),
  row('hard', { level: 'L3', dm: null, ocr: null }),
  row('o', { kind: 'confusable', serial: 'PO3' }),
  row('bad', { kind: 'confusable', serial: 'PO3', ocr: 'P03' }), // 表面 PO3 讀成 P03：誤放行
  row('eight', { kind: 'wrong_serial', serial: 'P08' }),
];

test('every metric matches the hand count, and hard levels stay out of the gated total', () => {
  const s = scoreSynthetic(ROWS);
  assert.deepEqual(s.total, { datamatrix: { k: 3, n: 4 }, serial: { k: 2, n: 4 }, released: { k: 1, n: 4 } });
  assert.deepEqual(s.byLevel.map(c => [c.level, c.datamatrix.k, c.datamatrix.n]), [['L0', 3, 4], ['L3', 0, 1]]);
  assert.deepEqual(s.pairs.confusable, { n: 2, caught: 0, refused: 1, released: 1 });
  assert.deepEqual(s.pairs.wrong_serial, { n: 1, caught: 0, refused: 1, released: 0 });
  assert.deepEqual([s.pairs.wrong_piece.n, s.pairs.wrong_piece.released, s.pairs.wrong_batch.n, s.pairs.wrong_batch.released], [5, 0, 5, 0]);
  assert.deepEqual(s.gates, { datamatrix: false, serial: false, falseRelease: false });
  assert.deepEqual(s.failures.map(f => [f.id.split('-').slice(3).join('-'), f.type]), [['miss', 'datamatrix_missed'], ['wrong-text', 'serial_misread'], ['missed-serial', 'serial_missed'],
    ['hard', 'datamatrix_missed'], ['hard', 'serial_missed'], ['bad', 'false_release'], ['bad', 'serial_misread']]);
});

test('gates sit exactly at 99% and 97%, and a set without counterexamples does not pass', () => {
  const many = (dmWrong, serialWrong) => scoreSynthetic(Array.from({ length: 600 }, (_, i) => row(String(i), { dm: i < dmWrong ? null : undefined, ocr: i < serialWrong ? null : undefined }))).gates;
  assert.deepEqual(many(6, 18), { datamatrix: true, serial: true, falseRelease: false });
  assert.deepEqual([many(7, 0).datamatrix, many(0, 19).serial], [false, false]);
});

test('intervals match published values and swapped dispatches always differ from the truth', () => {
  assert.deepEqual(interval({ k: 95, n: 100 }).map(v => v.toFixed(4)), ['0.8882', '0.9785']);
  assert.deepEqual(interval({ k: 0, n: 10 }).map(v => v.toFixed(4)), ['0.0000', '0.2775']);
  assert.equal(zeroUpper(300).toFixed(4), '0.0099');
  const kinds = { code: 0, date: 0 };
  for (const t of entries('dev').filter(e => e.kind === 'normal')) {
    const { wrong_piece: p, wrong_batch: b } = wrongDispatch(t);
    assert.ok(p.piece !== t.piece && /^P\d\d$/.test(p.piece) && p.code === t.recipe && p.date === t.date);
    assert.ok(b.piece === t.piece && (b.code !== t.recipe) !== (b.date !== t.date) && /^\d{8}$/.test(b.date));
    kinds[b.code !== t.recipe ? 'code' : 'date']++;
  }
  assert.ok(kinds.code > 400 && kinds.date > 400, JSON.stringify(kinds));
});

test('the report lists the planted false release, miss and misread one by one, and does not pass', () => {
  const photos = { 'iphone-dev': [{ id: '007', clean: true, ...scorePhoto(['A'], ['B']) }] };
  const { text, passed } = buildReport({ set: 'dev', rows: ROWS, photos });
  assert.equal(passed, false);
  for (const line of ['| t-confusable-L0-bad | 誤放行：相似字元 | `PM6-P03-20260101` | `P03` |', '| t-normal-L0-miss | 微碼漏讀 | `PM6-P03-20260101-', '| t-normal-L0-wrong-text | 序號錯讀 | `P03` | `P08` |'])
    assert.ok(text.includes(line), line);
  assert.match(text, /誤讀：iPhone 開發組 007/);
  assert.match(text, /實拍全部計分 .*\*\*未通過\*\*/); // 只有 1 張，不是 101 張
  assert.match(text, /不能當成驗收結果/);
  // 對照欄：微碼讀不到的那張沒有裁切圖，不能算讀對
  const texts = Object.fromEntries(ROWS.map(r => [r.id, { text: r.piece }]));
  assert.deepEqual(scoreOcr(ROWS, texts), { serial: { k: 3, n: 4 }, confusable: { k: 2, n: 2 }, wrong_serial: { k: 1, n: 1 } });
});

test('after the freeze any change to the reader, thresholds, templates, photos or the freeze itself is refused', () => {
  const root = mkdtempSync(join(tmpdir(), 'freeze-')), git = (...a) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { stdio: 'pipe' });
  try {
    for (const f of frozenFiles(ROOT)) { mkdirSync(dirname(join(root, f)), { recursive: true }); cpSync(join(ROOT, f), join(root, f)); }
    assert.throws(() => makeFreeze(root), /缺檔.*iphone-test/); // 驗收照片還沒匯入
    for (const g of ACCEPT_PHOTOS) { mkdirSync(dirname(join(root, photoManifest(g))), { recursive: true }); writeFileSync(join(root, photoManifest(g)), g); }
    assert.throws(() => assertFrozen(root), /還沒有凍結檔/);
    writeFileSync(join(root, FREEZE), JSON.stringify(makeFreeze(root)) + '\n');
    git('init', '-q'); assert.throws(() => assertFrozen(root), /還沒提交/);
    git('add', FREEZE); git('commit', '-q', '-m', 'freeze');
    const { freeze, commit } = assertFrozen(root);
    assert.match(commit, /^[0-9a-f]{40}$/);
    for (const f of ['services/vision/decode.js', 'services/vision/enhance.js', 'services/vision/serial.js', 'src/recognition.js', 'services/vision/glyphs/glyph-0.png', 'services/datagen/spec.v1.json', 'services/datagen/score.mjs', photoManifest('metal')]) {
      appendFileSync(join(root, f), ' ');
      assert.throws(() => assertFrozen(root), e => e.message.includes(f), f);
      cpSync(f.startsWith('.local') ? join(root, photoManifest('iphone-test')) : join(ROOT, f), join(root, f));
      if (f.startsWith('.local')) writeFileSync(join(root, f), 'metal');
      assert.deepEqual(changedFiles(freeze, root), [], f);
    }
    writeFileSync(join(root, 'services/vision/glyphs/glyph-X.png'), 'x');
    assert.deepEqual(changedFiles(freeze, root), ['services/vision/glyphs/glyph-X.png']);
    rmSync(join(root, 'services/vision/glyphs/glyph-X.png'));
    appendFileSync(join(root, FREEZE), ' \n{}');
    assert.throws(() => assertFrozen(root), /提交後改過/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an altered image, an edited truth list or a second formal run is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'images-')), png = encodePng({ width: 2, height: 2, data: new Uint8ClampedArray(16).fill(9) }), m = { id: 'a', image_sha256: sha256(png) };
  try {
    writeFileSync(join(dir, 'a.png'), png); assert.equal(readImage(dir, m).width, 2);
    appendFileSync(join(dir, 'a.png'), ' '); assert.throws(() => readImage(dir, m), /影像雜湊不符：a/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const good = entries('dev').map(t => ({ ...t, params: {}, image_sha256: 'x' }));
  checkManifest(good, 'dev');
  assert.throws(() => checkManifest(good.slice(1), 'dev'), /不符/);
  assert.throws(() => checkManifest(good.with(3, { ...good[3], serial: 'P99' }), 'dev'), /1 張不同/);
  assert.throws(() => checkManifest(good, 'accept', false), /凍結/);
  const facts = { freeze: 'f', manifest: 'm' }, started = { event: 'started', ...facts };
  assertMayRun([], facts); assertMayRun([started, { event: 'failed', ...facts }], facts); // 當掉可以重跑同一批
  assert.throws(() => assertMayRun([started, { event: 'finished', ...facts }], facts), /不能重跑/);
  assert.throws(() => assertMayRun([started], { ...facts, manifest: 'other' }), /不同/);
});
