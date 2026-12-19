import assert from 'node:assert/strict';
import test from 'node:test';
import { judge, parseCode, pieceCode } from '../src/recognition.js';

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const expected = { code: 'PM6', piece: 'P03', date: '20261219' };
const read = (dm, dmConf, ocr, ocrConf) => ({ datamatrix: { text: dm, confidence: dmConf }, ocr: { text: ocr, confidence: ocrConf } });
const code = piece => pieceCode('PM6', piece, '20261219');

test('a microcode carries recipe, piece and date and parses back', () => {
  const text = code('P03');
  assert.match(text, /^PM6-P03-20261219-[0-9A-Z]$/);
  assert.deepEqual(parseCode(text), { recipe: 'PM6', piece: 'P03', date: '20261219' });
  assert.equal(parseCode('PM6-P03-20261219'), null);
  assert.equal(parseCode(null), null);
});

test('any single misread character in a microcode, including 0/O, 1/I and 8/B, fails the check character', () => {
  for (const piece of ['P01', 'P03', 'P06']) {
    const text = code(piece);
    for (let i = 0; i < text.length; i++) {
      if (text[i] === '-') continue;
      for (const ch of ALPHABET) {
        if (ch === text[i]) continue;
        const misread = text.slice(0, i) + ch + text.slice(i + 1);
        const parsed = parseCode(misread);
        // 序號位置換成字母時格式本身就不對；其餘全靠檢查碼
        assert.equal(parsed, null, `${misread} should not parse`);
      }
    }
  }
});

test('swapping two neighbouring characters, such as P03 read as P30, fails the check character', () => {
  const text = code('P03'), body = text.slice(0, -2).replaceAll('-', '');
  let swaps = 0;
  for (let i = 0; i + 1 < body.length; i++) {
    if (body[i] === body[i + 1]) continue;
    const swapped = body.slice(0, i) + body[i + 1] + body[i] + body.slice(i + 2);
    const misread = `${swapped.slice(0, 3)}-${swapped.slice(3, 6)}-${swapped.slice(6)}-${text.at(-1)}`;
    assert.equal(parseCode(misread), null, misread);
    swaps++;
  }
  assert.ok(swaps >= 10);
});

test('judge outcomes follow the plan table', () => {
  const cases = [
    ['both read the dispatched piece', read(code('P03'), .97, 'P03', .9), 'match', undefined],
    ['both read another piece', read(code('P04'), .97, 'P04', .9), 'mismatch', undefined],
    ['microcode reads another piece, characters unreadable', read(code('P04'), .97, null, 0), 'mismatch', undefined],
    ['same serial from another recipe is another part', read(pieceCode('SP3', 'P03', '20261219'), .97, 'P03', .9), 'mismatch', undefined],
    ['confident readings disagree', read(code('P03'), .97, 'P04', .9), 'low_confidence', 'conflict'],
    ['microcode below threshold', read(code('P03'), .6, 'P03', .9), 'low_confidence', 'datamatrix'],
    ['a low reading of another piece is not a confirmed swap', read(code('P03'), .97, 'P04', .5), 'low_confidence', 'ocr'],
    ['nothing read', read(null, 0, null, 0), 'unreadable', 'both'],
    ['microcode check character wrong', read(code('P03').slice(0, -1) + (code('P03').endsWith('0') ? '1' : '0'), .97, 'P03', .9), 'unreadable', 'datamatrix'],
    ['characters confused 0/O', read(code('P03'), .97, 'PO3', .95), 'unreadable', 'ocr'],
  ];
  for (const [name, reading, result, reason] of cases) {
    const out = judge(reading, expected);
    assert.equal(out.result, result, name);
    assert.equal(out.reason, reason, name);
  }
  assert.deepEqual(judge(read(code('P04'), .97, 'P04', .9), expected).read, { datamatrix: 'P04', ocr: 'P04' });
});

test('every confusable character in a serial makes it unreadable, never a match or another piece', () => {
  for (let n = 1; n <= 6; n++) {
    const serial = `P0${n}`;
    for (const [from, to] of [['0', 'O'], ['1', 'I'], ['8', 'B']]) {
      if (!serial.includes(from)) continue;
      const out = judge(read(code(serial), .97, serial.replace(from, to), .95), { ...expected, piece: serial });
      assert.equal(out.result, 'unreadable', serial);
    }
  }
});

test('thresholds come from the batch settings', () => {
  const reading = read(code('P03'), .85, 'P03', .75);
  assert.equal(judge(reading, expected).result, 'match');
  assert.equal(judge(reading, expected, { datamatrix: .9, ocr: .7 }).result, 'low_confidence');
});
