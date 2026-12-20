// P5-0B：履歷副本的投影與共用測資（計畫第 6 節、T01～T02 的純函式部分）。
// 測資在 tests/fixtures/hermes-sync/，由 tools/hermes-fixtures.mjs 產生；三批實測帳不在版控裡，有才比對重新產生的結果。
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { LIMITS, ProjectionError, buildRequests, canonical, legacyRunUid, projectEvent, replicaStatus, RUN_UID_NAMESPACE,
  sha256, uuidV5 } from '../src/hermes-projection.js';
import { FIXTURES, buildFixtures, evidenceAvailable, UNTRUSTED_OCR, verifyDir } from '../tools/hermes-fixtures.mjs';
import { replay, viewAt, workpieceTrace } from './hermes-oracle.js';
import { validate } from './json-schema.js';

const read = f => JSON.parse(readFileSync(join(FIXTURES, f), 'utf8'));
const schema = read('factory-events.v1.schema.json');
const check = (def, value) => validate(schema, { $ref: `#/$defs/${def}` }, value);
const CASES = readdirSync(join(FIXTURES, 'requests')).map(f => f.replace('.json', '')).sort();
const load = name => ({ requests: read(`requests/${name}.json`), expected: read(`expected/${name}.json`) });
const events = name => load(name).requests.flatMap(r => r.events);

test('the fixture directory matches its manifest', () => {
  const { ok, bad, extra } = verifyDir(FIXTURES);
  assert.ok(ok, `與清單不符：${[...bad, ...extra].join(', ')}`);
});

test('T01: every request is a valid, contiguous segment within the count and byte limits', () => {
  for (const name of CASES) {
    const { requests, expected } = load(name);
    let next = 1;
    for (const r of requests) {
      assert.deepEqual(check('events_request', r), [], name);
      assert.equal(r.from_seq, next, `${name} 段落要接續`);
      r.events.forEach((e, i) => assert.equal(e.seq, r.from_seq + i));
      next = r.events.at(-1).seq + 1;
      assert.ok(r.events.length <= LIMITS.maxEvents && Buffer.byteLength(JSON.stringify(r)) <= LIMITS.maxBytes);
      assert.ok(r.events.at(-1).seq <= r.local_seq);
      assert.equal('run' in r, r.from_seq === 1, '只有含第 1 筆的段附表頭');
      for (const rev of r.revisions ?? []) assert.ok(rev.effective_seq >= r.from_seq && rev.effective_seq <= r.events.at(-1).seq);
    }
    assert.equal(next - 1, expected.event_count);
  }
});

test('T01: the three measured batches keep 129, 61 and 59 events with source times left null', () => {
  const counts = ['so001_normal', 'so002_swap', 'so002_isolate'].map(n => events(n).length);
  assert.deepEqual(counts, [129, 61, 59]);
  assert.equal(counts.reduce((a, b) => a + b), 249);
  for (const n of ['so001_normal', 'so002_swap', 'so002_isolate'])
    assert.ok(events(n).every(e => e.occurred_at === null && e.recorded_at === null), '來源沒有時間就傳 null');
  assert.ok(load('so001_normal').requests.length >= 2, 'SO-001 至少分兩段');
});

test('T01: replaying the compact requests reproduces the independent trace at every cut', () => {
  for (const name of CASES) {
    const { requests, expected } = load(name), back = replay(requests);
    for (const cut of expected.prefixes) {
      const view = viewAt(back.run, back.events, cut.as_of_seq);
      assert.equal(view.state.fault, null, `${name}@${cut.as_of_seq}`);
      assert.deepEqual([view.state.status, view.state.revision], [cut.status, cut.schedule_revision], `${name}@${cut.as_of_seq}`);
      for (const [piece, trace] of Object.entries(cut.traces)) {
        assert.deepEqual(check('workpiece_trace', trace), []);
        assert.deepEqual(workpieceTrace(view, piece), trace, `${name}@${cut.as_of_seq} ${piece}`);
      }
    }
    const final = viewAt(back.run, back.events);
    for (const [piece, trace] of Object.entries(expected.final)) assert.deepEqual(workpieceTrace(final, piece), trace, `${name} ${piece}`);
  }
});

const stations = trace => trace.operations.map(o => `${o.station}:${o.stage}`);
const cut = (name, n) => load(name).expected.prefixes.find(p => p.as_of_seq === n);

test('T01: the expected traces match the plan section 6 facts', () => {
  assert.deepEqual(stations(load('so001_normal').expected.final.P03), ['CNC-ROUGH-01', 'GRIND-01', 'WIRE-01', 'CNC-FEAT-01', 'EDM-01',
    'CNC-FIN-01', 'CMM-01'].map(s => `${s}:done`));

  const swap = load('so002_swap').expected.final.P03, cmm = swap.operations.at(-1);
  assert.deepEqual(stations(swap), ['CNC-ROUGH-01:done', 'GRIND-01:done', 'CMM-01:done']);
  const [first, second] = cmm.recognition_attempts;
  assert.deepEqual([first.seq, first.result, first.datamatrix.text, first.ocr.text, first.datamatrix.confidence],
    [29, 'mismatch', 'SP3-P04-20261220-Z', 'P04', 1]);
  assert.ok(Math.abs(first.ocr.confidence - 0.927247) < 1e-6);
  assert.deepEqual(cmm.interventions.map(a => [a.seq, a.action]), [[31, 'replace']]);
  assert.deepEqual([second.seq, second.result], [32, 'match']);
  assert.ok(cmm.mes_in.seq > 32 && cmm.mes_out.seq > cmm.mes_in.seq);
  const stop = events('so002_swap').find(e => e.seq === 30), p05 = events('so002_swap').find(e => e.seq === 41);
  assert.deepEqual([stop.type, stop.reason, stop.operation_id], ['interlock.raised', 'mismatch', 'P03-CMM-03']);
  assert.deepEqual([p05.type, p05.operation_id], ['mes.track_in', 'P05-ROUGH-01']);
  assert.deepEqual(stations(cut('so002_swap', 29).traces.P03).at(-1), 'CMM-01:at_gate', '只讀到 P04 不代表進站');

  const iso = load('so002_isolate').expected;
  assert.deepEqual([cut('so002_isolate', 30).schedule_revision, cut('so002_isolate', 31).schedule_revision], [1, 2]);
  const gone = iso.final.P03.operations.at(-1);
  assert.deepEqual([gone.station, gone.stage, gone.cancelled_revision, gone.mes_in, gone.mes_out], ['CMM-01', 'cancelled', 2, null, null]);
  assert.deepEqual(gone.recognition_attempts.map(r => r.result), ['mismatch'], '取消的那站保留辨識證據');
  assert.deepEqual(stations(cut('so002_isolate', 30).traces.P03).at(-1), 'CMM-01:at_gate', '截到 30 不提前套用第 2 版');
});

test('T01: the generated cases cover three reschedules, MES exhaustion, reused ids, other sources and untrusted text', () => {
  const three = load('so002_three_isolations').expected;
  assert.deepEqual(three.revisions.map(r => r.isolate.length), [0, 1, 2, 3]);
  for (const r of three.revisions.slice(1)) {
    const before = cut('so002_three_isolations', r.effective_seq - 1), at = cut('so002_three_isolations', r.effective_seq);
    assert.deepEqual([before.schedule_revision, at.schedule_revision], [r.revision - 1, r.revision]);
  }
  const lock = events('so002_mes_exhausted').find(e => e.type === 'interlock.raised');
  assert.deepEqual([lock.reason, lock.call], ['mes_failed', 'track_in']);

  const ids = CASES.map(n => load(n).expected).filter(e => e.production_run_id === 'prod-20261219-001');
  assert.equal(ids.length, 3);
  assert.equal(new Set(ids.map(e => e.run_uid)).size, 3, '同來源重用批號，UID 各不相同');
  const [mac, live] = ['so002_swap', 'so002_swap_live_source'].map(n => load(n).expected);
  assert.deepEqual([mac.production_run_id, mac.source, live.source], [live.production_run_id, 'mac', 'mac-p5-live-1']);
  assert.notEqual(mac.run_uid, live.run_uid);
  assert.deepEqual(events('so002_swap'), events('so002_swap_live_source'), '換來源只換身分，事件相同');

  const untrusted = events('so002_release_untrusted');
  assert.ok(untrusted.some(e => e.reading?.ocr.text === UNTRUSTED_OCR), '傳輸不改寫不可信文字，交給查詢端轉義');
  const note = untrusted.find(e => e.action === 'release').note;
  assert.ok(note.startsWith('</untrusted_ocr>') && note.endsWith('…') && [...note].length === 2000);
});

test('T01: identity vectors and canonical JSON are reproducible', () => {
  const vectors = read('vectors.v1.json');
  assert.equal(RUN_UID_NAMESPACE, '13ea4f45-b957-5b50-b016-29fa61e9bd8d');
  for (const v of vectors.run_uid.vectors) {
    assert.equal(canonical(v.identity), v.name);
    assert.equal(uuidV5(vectors.run_uid.namespace, v.name), v.uuid);
    assert.equal(load(v.case).expected.run_uid, v.uuid);
  }
  for (const v of vectors.canonical) {
    assert.equal(canonical(v.value), v.canonical);
    assert.equal(sha256(v.canonical), v.sha256);
  }
  assert.equal(vectors.canonical[0].canonical, '{"a":[0.9272473663485781,1,0,0,1e-7,1e+21,123456789012],"b":1,"c":null}');
});

test('T01: regenerating from the measured ledgers gives byte-identical fixtures', { skip: !evidenceAvailable() && '沒有 .local/evidence' },
  async () => {
    const files = await buildFixtures();
    for (const [f, text] of Object.entries(files)) assert.equal(readFileSync(join(FIXTURES, f), 'utf8'), text, f);
  });

test('the code limits, settings and permission matrix agree', () => {
  const { limits } = read('settings.v1.json'), perms = read('permissions.v1.json');
  assert.deepEqual(LIMITS, { maxEvents: limits.max_events, targetBytes: limits.target_bytes, maxBytes: limits.max_bytes });
  assert.equal(perms.modes.planning.tools.length, 13);
  assert.deepEqual(perms.modes.production_analysis.tools, perms.browser.remote_tools);
  assert.ok(perms.modes.production_analysis.tools.every(t => !perms.modes.planning.tools.includes(t)));
});

// ---- 投影的規則（用實測批次的帳形狀做小例子） ----
const RUN = { id: 'prod-20261220-099', orderId: 'SO-002', recipeCode: 'SP3', createdAt: '2026-12-20T00:00:00.000Z',
  scenario: { name: 'swap', seed: 1 }, revisions: [{ revision: 1, effectiveSeq: 1, effectiveTick: 0, durationTicks: 100, isolate: [],
    operations: [{ id: 'P03-CMM-03', piece: 'P03', step: 'CMM', index: 3, station: 'CMM-01', start: 10, end: 20 }] }] };
const base = (seq, type, extra = {}) => ({ seq, type, event_id: `${RUN.id}:${type}:${seq}`, production_run_id: RUN.id,
  order_id: RUN.orderId, schedule_revision: 1, sim_tick: 0, ...extra });

test('projectEvent keeps the whitelist, drops images, boxes and timings, and refuses another batch', () => {
  const raw = base(5, 'recognition.completed', { operation_id: 'P03-CMM-03', station: 'CMM-01', step: 'CMM', attempt: 1,
    expected_piece: 'P03', result: 'unreadable', reason: 'both', operator: null, extra: 'x',
    reading: { datamatrix: { text: null, confidence: 0, box: {} }, ocr: { text: 'P0', confidence: 0.5, chars: [] },
      timing: { total: 3 }, capture: { id: 'cap-1', width: 640 } } });
  const out = projectEvent(RUN, raw);
  assert.deepEqual(check('event', out), []);
  assert.deepEqual(out.reading, { datamatrix: { text: null, confidence: 0 }, ocr: { text: 'P0', confidence: 0.5 }, capture_id: 'cap-1' });
  assert.ok(!('extra' in out) && !('operator' in out) && out.occurred_at === null);
  assert.throws(() => projectEvent(RUN, { ...raw, order_id: 'SO-001' }), e => e.code === 'other_batch');
  assert.throws(() => projectEvent(RUN, { ...raw, operation_id: 'x'.repeat(65) }), e => e.code === 'invalid_field' && /operation_id/.test(e.message));
});

test('buildRequests attaches a revision with its schedule.revised, the header on request, and refuses oversize or gaps', () => {
  const run = { ...RUN, revisions: [...RUN.revisions, { ...RUN.revisions[0], revision: 2, effectiveSeq: 3, isolate: [{ piece: 'P03', tick: 10 }] }] };
  const evs = [base(1, 'schedule.published', { transaction_id: 'T1' }), base(2, 'production.started'),
    base(3, 'schedule.revised', { schedule_revision: 2, revision: 2, piece: 'P03', operator: '甲' })];
  const [one] = buildRequests({ source: 'mac', runUid: legacyRunUid('mac', run), run, events: evs });
  assert.deepEqual(one.revisions.map(r => r.revision), [1, 2]);
  const tail = buildRequests({ source: 'mac', runUid: legacyRunUid('mac', run), run, events: evs, fromSeq: 3 });
  assert.deepEqual([tail[0].from_seq, 'run' in tail[0], tail[0].revisions.map(r => r.revision)], [3, false, [2]]);
  assert.ok('run' in buildRequests({ source: 'mac', runUid: legacyRunUid('mac', run), run, events: evs, fromSeq: 2, header: true })[0]);
  const small = { maxEvents: 2, targetBytes: 1, maxBytes: 65536 };
  assert.deepEqual(buildRequests({ source: 'mac', runUid: legacyRunUid('mac', run), run, events: evs, limits: small })
    .map(r => r.events.length), [1, 1, 1], '超過目標大小就一筆一段');
  assert.throws(() => buildRequests({ source: 'mac', runUid: 'u', run, events: evs, limits: { ...small, maxBytes: 100 } }),
    e => e instanceof ProjectionError && e.code === 'too_large' && e.detail.size > 100);
  assert.throws(() => buildRequests({ source: 'mac', runUid: 'u', run, events: [evs[0], evs[2]] }), e => e.code === 'gap');
  assert.throws(() => buildRequests({ source: 'Mac', runUid: 'u', run, events: evs }), e => e.code === 'invalid_field');
  assert.throws(() => legacyRunUid('mac', { ...run, createdAt: undefined }), e => e.code === 'identity_unknown');
});

test('T02: zero events send nothing; schedule confirmation alone stays ready; status follows the local state machine', () => {
  assert.deepEqual(buildRequests({ source: 'mac', runUid: legacyRunUid('mac', RUN), run: RUN, events: [] }), []);
  assert.equal(replicaStatus([]), 'ready');
  assert.equal(replicaStatus([{ type: 'schedule.published' }]), 'ready');
  for (const name of CASES) {
    const all = events(name);
    for (const p of load(name).expected.prefixes) assert.equal(replicaStatus(all.slice(0, p.as_of_seq)), p.status, `${name}@${p.as_of_seq}`);
  }
});
