// 假 Agent（P5-3）：在記憶體裡照契約第 4、5 節收履歷副本，給同步服務做故障注入。
// 每個請求先驗簽、再用共用 schema 驗格式，所以同步服務送出的每一段都順便核對了契約。
// 規則對照 Mail-Agent 的 agent/modules/factory/events.py：連續前綴、重疊逐筆比對、gap、conflict、表頭與版本不可改寫，
// 衝突記在批次上（對帳的 blocked），下一次成功的 /events 才清掉。
//   faults.push({ path, reply | drop | hang | reset, times, when })  依序套用到符合的請求
//     reply: { status, body, headers }  不處理，直接回
//     drop: true   照常入帳，然後切斷連線（回覆遺失）
//     reset: true  不入帳就切斷連線
//     hang: true   掛住到 release()（或用戶端逾時）
//   wipe(uid, keep = 0)  模擬遠端還原：只留前 keep 筆，keep = 0 連批次都刪
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { canonical, replicaStatus } from '../src/hermes-projection.js';
import { signRequest } from '../src/hermes-server.js';
import { FIXTURES } from '../tools/hermes-fixtures.mjs';
import { validate } from './json-schema.js';

const SCHEMA = JSON.parse(readFileSync(join(FIXTURES, 'factory-events.v1.schema.json'), 'utf8'));

export async function fakeAgent({ secret = 'test-secret', maxBytes = 65536, sources = null } = {}) {
  const runs = new Map(), requests = [], faults = [], hung = new Set();
  let active = 0, peak = 0;
  const perRun = new Map(), perRunPeak = new Map();
  const now = () => new Date().toISOString();

  const reject = (status, error, message, extra = {}) => ({ status, body: { error, message, ...extra } });
  const conflict = (req, run, kind, message, where = {}) => {
    run.conflict = `${kind}: ${message}`;
    return reject(409, 'conflict', message, { source: req.source, run_uid: req.run_uid, synced_seq: run.synced, conflict: { kind, ...where } });
  };

  function events(req) {
    const k = `${req.source}:${req.run_uid}`;
    let run = runs.get(k);
    if (!run) {
      if (req.from_seq > 1) return reject(409, 'gap', '遠端沒有這個批次', { source: req.source, run_uid: req.run_uid, synced_seq: 0 });
      run = { id: req.production_run_id, header: req.run, revisions: [], events: [], synced: 0, sourceLocal: 0,
        progressAt: null, contactAt: null, conflict: null };
      runs.set(k, run);
    }
    if (run.id !== req.production_run_id) return conflict(req, run, 'identity', '批號不符', { field: 'production_run_id' });
    if (req.run && canonical(req.run) !== canonical(run.header)) return conflict(req, run, 'identity', '表頭不符', { field: 'run' });
    if (req.from_seq > run.synced + 1) return reject(409, 'gap', `遠端只到 ${run.synced}`, { source: req.source, run_uid: req.run_uid, synced_seq: run.synced });
    const revisions = [...run.revisions];
    for (const rev of req.revisions ?? []) {
      const old = revisions.find(r => r.revision === rev.revision);
      if (old && canonical(old) !== canonical(rev)) return conflict(req, run, 'revision', '版本不符', { revision: rev.revision });
      if (!old) {
        if (rev.revision !== revisions.length + 1) return conflict(req, run, 'revision', '版本不連續', { revision: rev.revision });
        revisions.push(rev);
      }
    }
    const fresh = [];
    for (const e of req.events) {
      if (e.seq <= run.synced) {
        const kept = run.events[e.seq - 1];
        if (canonical(kept) !== canonical(e))
          return conflict(req, run, kept.event_id === e.event_id ? 'event' : 'event_id', `seq ${e.seq} 不符`, { seq: e.seq });
      } else {
        if (run.events.some(x => x.event_id === e.event_id)) return conflict(req, run, 'event_id', '事件 ID 重複', { seq: e.seq });
        fresh.push(e);
      }
    }
    const stamp = now();
    if (fresh.length) {
      run.revisions = revisions;
      run.events.push(...fresh);
      run.synced = run.events.length;
      run.progressAt = stamp;
    }
    run.sourceLocal = Math.max(run.sourceLocal, req.local_seq);
    run.contactAt = stamp;
    run.conflict = null;
    return { status: 200, body: { source: req.source, run_uid: req.run_uid, synced_seq: run.synced, stored: fresh.length,
      duplicate: req.events.length - fresh.length, source_local_seq: run.sourceLocal, last_progress_at: run.progressAt,
      last_contact_at: run.contactAt, status: replicaStatus(run.events) } };
  }

  function status(req) {
    const stamp = now();
    return { status: 200, body: { source: req.source, next_cursor: null, runs: req.runs.map(item => {
      const run = runs.get(`${req.source}:${item.run_uid}`);
      if (!run) return { run_uid: item.run_uid, exists: false, synced_seq: 0, source_local_seq: 0, last_progress_at: null,
        last_contact_at: null, blocked: null };
      run.sourceLocal = Math.max(run.sourceLocal, item.local_seq);
      run.contactAt = stamp;
      return { run_uid: item.run_uid, exists: true, synced_seq: run.synced, source_local_seq: run.sourceLocal,
        last_progress_at: run.progressAt, last_contact_at: run.contactAt, blocked: run.conflict };
    }) } };
  }

  const ROUTES = { '/factory/events': ['events_request', events], '/factory/events/status': ['status_request', status] };

  function handle(path, headers, raw) {
    const route = ROUTES[path];
    if (!route) return reject(404, 'bad_request', '沒有這個路由');
    const ts = headers['x-agent-timestamp'];
    if (!ts || headers['x-agent-signature'] !== signRequest(secret, ts, 'POST', path, raw))
      return reject(401, 'unauthorized', '簽章不符');
    if (raw.length > maxBytes) return reject(413, 'too_large', 'body 太大', { size: raw.length, limit: maxBytes });
    let body;
    try { body = JSON.parse(raw.toString('utf8')); } catch { return reject(400, 'bad_request', '不是 JSON'); }
    if (sources && !sources.includes(body.source)) return reject(403, 'forbidden_source', '不允許的來源');
    const [def, fn] = route, errors = validate(SCHEMA, { $ref: `#/$defs/${def}` }, body);
    if (errors.length) return reject(422, 'invalid', errors[0].slice(0, 500), { path: errors[0].split(':')[0] });
    return fn(body);
  }

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks), path = req.url;
    let parsed = null;
    try { parsed = JSON.parse(raw.toString('utf8')); } catch { /* 交給 handle 回 400 */ }
    const uid = parsed?.run_uid;
    const entry = { path, from_seq: parsed?.from_seq, count: parsed?.events?.length, run_uid: uid, bytes: raw.length,
      body: parsed, at: Date.now() };
    requests.push(entry);
    // 在途上限只算推送段（對帳請求另外跑）
    const push = path === '/factory/events';
    if (push) {
      active++; peak = Math.max(peak, active);
      perRun.set(uid, (perRun.get(uid) ?? 0) + 1);
      perRunPeak.set(uid, Math.max(perRunPeak.get(uid) ?? 0, perRun.get(uid)));
    }
    const done = () => { if (push) { active--; perRun.set(uid, perRun.get(uid) - 1); } };
    const i = faults.findIndex(f => (!f.path || f.path === path) && (!f.when || f.when(parsed)) && f.times !== 0);
    const fault = i >= 0 ? faults[i] : null;
    if (fault) { fault.times = (fault.times ?? 1) - 1; entry.fault = fault.reply?.status ?? Object.keys(fault).find(k => fault[k] === true); }
    if (fault?.hang) await new Promise(resolve => { hung.add(resolve); res.on('close', resolve); });
    if (fault?.reset) { done(); return res.destroy(); }
    const out = fault?.reply ?? handle(path, req.headers, raw);
    entry.status = out.status;
    done();
    if (fault?.drop) return res.destroy();
    if (res.destroyed) return;
    res.writeHead(out.status, { 'content-type': 'application/json', ...(out.headers ?? {}) });
    res.end(JSON.stringify(out.body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  return {
    url: `http://127.0.0.1:${server.address().port}`, secret, runs, requests, faults,
    get peak() { return peak; }, perRunPeak,
    events: (source, uid) => runs.get(`${source}:${uid}`)?.events ?? [],
    run: (source, uid) => runs.get(`${source}:${uid}`) ?? null,
    wipe(source, uid, keep = 0) {
      const k = `${source}:${uid}`, run = runs.get(k);
      if (!run) return;
      if (keep === 0) return runs.delete(k);
      run.events = run.events.slice(0, keep);
      run.synced = keep;
      run.revisions = run.revisions.filter(r => r.effective_seq <= keep);
      run.sourceLocal = keep;
    },
    release() { for (const resolve of hung) resolve(); hung.clear(); },
    async close() {
      this.release();
      server.closeAllConnections();
      server.close();
    },
  };
}
