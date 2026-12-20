// 履歷副本的投影（P5-0B，契約見 tests/fixtures/hermes-sync/CONTRACT.md）。純函式，只在 Node 用：
//   projectEvent(run, event)  本機事件 → 精簡事件（白名單、限長，缺的時間傳 null）
//   projectRevision(rev)      派工版本 → 精簡版本
//   runHeader(run)            批次表頭（訂單、配方、情境、建立時間）
//   buildRequests(...)        POST /factory/events 的請求，依筆數與完整 UTF-8 位元組分段
//   legacyRunUid(source, run) 舊批次的可重現 UID（UUID v5）
//   replicaStatus(events)     依本機狀態機推算副本狀態
//   canonical(value)          比對用的正規化 JSON（RFC 8785）
// 批次帳（services/production/store.js）是生產事實的唯一來源，這裡只讀它給的 run 與 events。
import { createHash } from 'node:crypto';

export const SCHEMA_VERSION = 1;
// 與 tests/fixtures/hermes-sync/settings.v1.json 的 limits 相同（測試核對）
export const LIMITS = Object.freeze({ maxEvents: 100, targetBytes: 49152, maxBytes: 65536 });
export const SOURCE_PATTERN = /^[a-z][a-z0-9-]{0,47}$/;

export class ProjectionError extends Error {
  constructor(code, detail = {}) {
    super(`${code}${detail.path ? ` at ${detail.path}` : ''}`);
    this.code = code;
    this.detail = detail;
  }
}

// 識別欄位超長或格式不對就拒絕（封鎖該批）；自由文字依上限截斷，結尾補「…」
const IDS = { event_id: 200, operation_id: 64, piece: 32, station: 64, step: 32, expected_piece: 32, transaction_id: 64,
  call: 32, action: 32, result: 64 };
const TEXT = { reason: 64, code: 64, operator: 64, note: 2000 };
const READ_TEXT = 256;
const OPTIONAL = ['operation_id', 'piece', 'station', 'step', 'attempt', 'expected_piece', 'result', 'reason', 'action',
  'operator', 'note', 'transaction_id', 'call', 'code', 'revision'];

const clip = (text, max) => {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`;
};
const int = (value, path, min) => {
  if (!Number.isInteger(value) || value < min) throw new ProjectionError('invalid_field', { path });
  return value;
};

function field(key, value, path) {
  if (key === 'attempt') return int(value, path, 1);
  if (key === 'revision') return int(value, path, 1);
  if (typeof value !== 'string') throw new ProjectionError('invalid_field', { path });
  if (key in IDS) {
    if (!value || [...value].length > IDS[key]) throw new ProjectionError('invalid_field', { path });
    return value;
  }
  return clip(value, TEXT[key]);
}

// 自由文字依契約限長後的本機事件：副本只會有截斷後的文字，正解也要以它為準
export function clipFreeText(event) {
  const out = { ...event };
  for (const key of Object.keys(TEXT)) if (typeof out[key] === 'string') out[key] = clip(out[key], TEXT[key]);
  if (out.reading) out.reading = Object.fromEntries(Object.entries(out.reading).map(([k, v]) =>
    [k, typeof v?.text === 'string' ? { ...v, text: clip(v.text, READ_TEXT) } : v]));
  return out;
}

const readValue = (value, path) => {
  const text = value?.text ?? null, confidence = value?.confidence ?? null;
  if (text !== null && typeof text !== 'string') throw new ProjectionError('invalid_field', { path: `${path}.text` });
  if (confidence !== null && !(typeof confidence === 'number' && confidence >= 0 && confidence <= 1))
    throw new ProjectionError('invalid_field', { path: `${path}.confidence` });
  return { text: text === null ? null : clip(text, READ_TEXT), confidence };
};

// 本機事件 → 精簡事件。先核對事件屬於這批（訂單與批號），再丟掉白名單外的欄位
export function projectEvent(run, event) {
  const at = `events[seq=${event.seq}]`;
  if (event.production_run_id !== run.id || event.order_id !== run.orderId) throw new ProjectionError('other_batch', { path: at });
  const out = { seq: int(event.seq, `${at}.seq`, 1), event_id: field('event_id', event.event_id, `${at}.event_id`),
    type: event.type, sim_tick: int(event.sim_tick, `${at}.sim_tick`, 0),
    occurred_at: event.occurred_at ?? null, recorded_at: event.recorded_at ?? null,
    schedule_revision: int(event.schedule_revision, `${at}.schedule_revision`, 1) };
  for (const key of OPTIONAL) if (event[key] != null) out[key] = field(key, event[key], `${at}.${key}`);
  if (event.reading != null) out.reading = { datamatrix: readValue(event.reading.datamatrix, `${at}.reading.datamatrix`),
    ocr: readValue(event.reading.ocr, `${at}.reading.ocr`), capture_id: event.reading.capture?.id ?? null };
  return out;
}

export const projectRevision = rev => ({ revision: rev.revision, effective_seq: rev.effectiveSeq, effective_tick: rev.effectiveTick,
  duration_ticks: rev.durationTicks, isolate: (rev.isolate ?? []).map(({ piece, tick }) => ({ piece, tick })),
  operations: rev.operations.map(({ id, piece, step, station, start, end }) => ({ id, piece, step, station, start, end })) });

export function runHeader(run) {
  if (typeof run.createdAt !== 'string') throw new ProjectionError('identity_unknown', { path: 'run.created_at' });
  return { order_id: run.orderId, recipe: { code: run.recipeCode, version: run.recipeVersion ?? null },
    scenario: { name: run.scenario.name, seed: run.scenario.seed }, created_at: run.createdAt };
}

const bytes = body => new TextEncoder().encode(JSON.stringify(body)).length;

// 從 fromSeq 起送到最後一筆。header：這段要附表頭（遠端還沒確認，或第 1 筆在段內）。
// 每段附生效序號落在段內的版本（第 1 版跟第 1 筆、第 N 版跟它的 schedule.revised）。
// 每段 ≤ maxEvents 筆、盡量 ≤ targetBytes；單筆加必要表頭仍超過 maxBytes 就丟 too_large，不截事件
export function buildRequests({ source, runUid, run, events, fromSeq = 1, localSeq = events.at(-1)?.seq ?? 0, header = false,
  limits = LIMITS }) {
  if (!SOURCE_PATTERN.test(source)) throw new ProjectionError('invalid_field', { path: 'source' });
  const pending = events.filter(e => e.seq >= fromSeq).map(e => projectEvent(run, e));
  pending.forEach((e, i) => { if (e.seq !== fromSeq + i) throw new ProjectionError('gap', { path: `events[seq=${e.seq}]` }); });
  const revisions = run.revisions.map(projectRevision), head = runHeader(run);
  const body = list => {
    const from = list[0].seq, to = list.at(-1).seq, revs = revisions.filter(r => r.effective_seq >= from && r.effective_seq <= to);
    return { schema_version: SCHEMA_VERSION, source, run_uid: runUid, production_run_id: run.id, from_seq: from, local_seq: localSeq,
      ...(header || from === 1 ? { run: head } : {}), ...(revs.length ? { revisions: revs } : {}), events: list };
  };
  const out = [];
  let current = [];
  for (const event of pending) {
    const next = [...current, event];
    if (current.length && (next.length > limits.maxEvents || bytes(body(next)) > limits.targetBytes)) {
      out.push(body(current));
      current = [event];
    } else current = next;
    if (current.length === 1 && bytes(body(current)) > limits.maxBytes)
      throw new ProjectionError('too_large', { path: `events[seq=${event.seq}]`, size: bytes(body(current)), limit: limits.maxBytes });
  }
  if (current.length) out.push(body(current));
  return out;
}

// 本機狀態機（production-run.js 的 foldRun）的狀態部分：派工確認仍是 ready，零事件也是 ready
const NEXT = { 'production.started': 'running', 'interlock.raised': 'stopped', 'production.resumed': 'running',
  'production.completed': 'completed', 'production.terminated': 'terminated' };
export const replicaStatus = events => events.reduce((status, e) => NEXT[e.type] ?? status, 'ready');

// RFC 8785：鍵依 UTF-16 排序、無空白、數字用 ECMAScript 的最短表示
export function canonical(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new ProjectionError('invalid_number');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.keys(value).filter(k => value[k] !== undefined).sort()
    .map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
}

export const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');

// RFC 4122 UUID v5（SHA-1）
export function uuidV5(namespace, name) {
  const ns = Buffer.from(namespace.replaceAll('-', ''), 'hex');
  const hash = createHash('sha1').update(ns).update(name, 'utf8').digest().subarray(0, 16);
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
const NAMESPACE_URL = '6ba7b811-9dad-11d1-80b4-00c04fd430c8';
export const RUN_UID_NAMESPACE = uuidV5(NAMESPACE_URL, 'urn:agent-factory:hermes:run-uid:v1');

// 舊批次（P5 前建立、沒有身分表的）首次納入時的 UID：來源＋不可變的批號、建立時間、表頭與第 1 版派工
export function legacyIdentity(source, run) {
  if (!SOURCE_PATTERN.test(source)) throw new ProjectionError('invalid_field', { path: 'source' });
  const first = run.revisions?.[0];
  if (typeof run.id !== 'string' || first?.revision !== 1) throw new ProjectionError('identity_unknown', { path: 'run' });
  const { order_id, recipe, scenario, created_at } = runHeader(run);
  return { v: 1, source, production_run_id: run.id, created_at, order_id, recipe, scenario,
    revision1_sha256: sha256(canonical(projectRevision(first))) };
}
export const legacyRunUid = (source, run) => uuidV5(RUN_UID_NAMESPACE, canonical(legacyIdentity(source, run)));
