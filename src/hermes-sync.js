// Hermes 履歷副本同步服務（P5-3，計畫 3.3～3.5；契約見 tests/fixtures/hermes-sync/CONTRACT.md）。
// 在 Node 跑，不碰瀏覽器。把批次帳已提交的事件依序推到 Mail-Agent 的 POST /factory/events，
// 並用 POST /factory/events/status 對帳。生產不等它：批次帳提交後才通知，網路怎麼壞都不影響入帳。
//
//   syncConfig(env)               讀 HERMES_FACTORY_* 設定，回可不可以啟用與原因
//   httpTransport({ url, secret }) 簽章後 POST，回 { status, body, retryAfter }；逾時與斷線丟 TransportError
//   createHermesSync({ store, transport, source, destination }) → { start, stop, notify, sync, status }
//
// 每批一次只有一段在途，整體至多 maxInFlight 段，分析目標優先，其餘依上次處理時間輪替。
// 每段推完都重新排程，所以多批積壓時不會被一批占滿。回覆依契約第 5 節分類（REPLY）：
//   前移游標、對帳、封鎖該批、暫停整條連線、縮段、退避重試。永久錯誤不熱重試。
import { randomUUID } from 'node:crypto';
import { buildRequests, LIMITS, ProjectionError, SCHEMA_VERSION, SOURCE_PATTERN } from './hermes-projection.js';
import { signRequest } from './hermes-server.js';

export const SYNC = Object.freeze({
  coalesceMs: 300, maxInFlight: 2, backoffS: [1, 2, 5, 10, 30], requestTimeoutMs: 10000, progressReportS: 15,
  staleAfterS: 45, reconcileIntervalS: 300, statusPageSize: 100, waitMs: 3000, leaseS: 60,
});
const TERMINAL = new Set(['production.completed', 'production.terminated']);

export class TransportError extends Error {}

// 目的端身分：小寫 scheme 與 host、去掉預設埠與結尾斜線，不含密鑰
export function destinationId(url) {
  const u = new URL(url);
  const port = u.port && !((u.protocol === 'https:' && u.port === '443') || (u.protocol === 'http:' && u.port === '80')) ? `:${u.port}` : '';
  return `${u.protocol}//${u.hostname.toLowerCase()}${port}${u.pathname.replace(/\/+$/, '')}`;
}

const truthy = value => /^(1|true|yes|on)$/i.test(String(value ?? '').trim());

// 預設關閉。開了還要 URL、SECRET 與合法來源；不合格就不啟動，原因給看板顯示
export function syncConfig(env) {
  const enabled = truthy(env.HERMES_FACTORY_SYNC_ENABLED);
  const source = env.HERMES_FACTORY_SOURCE || 'mac', url = env.HERMES_FACTORY_URL, secret = env.HERMES_FACTORY_SECRET;
  const base = { enabled, source, history: truthy(env.HERMES_FACTORY_SYNC_HISTORY) };
  if (!enabled) return { ...base, ok: false, problem: 'disabled' };
  if (!url || !secret) return { ...base, ok: false, problem: '未設定 HERMES_FACTORY_URL 或 HERMES_FACTORY_SECRET' };
  if (!SOURCE_PATTERN.test(source)) return { ...base, ok: false, problem: `HERMES_FACTORY_SOURCE 不合格：${source}` };
  let destination;
  try { destination = destinationId(url); } catch { return { ...base, ok: false, problem: 'HERMES_FACTORY_URL 不是網址' }; }
  return { ...base, ok: true, url, secret, destination };
}

export function httpTransport({ url, secret, timeoutMs = SYNC.requestTimeoutMs, fetch = globalThis.fetch }) {
  return async (path, payload) => {
    const target = `/factory${path}`, body = JSON.stringify(payload), timestamp = Math.floor(Date.now() / 1000);
    let res;
    try {
      res = await fetch(new URL(target, url), { method: 'POST', body, signal: AbortSignal.timeout(timeoutMs),
        headers: { 'content-type': 'application/json', 'X-Agent-Timestamp': String(timestamp),
          'X-Agent-Signature': signRequest(secret, timestamp, 'POST', target, body) } });
    } catch (error) {
      throw new TransportError(error.name === 'TimeoutError' ? 'timeout' : 'unreachable');
    }
    const text = await res.text().catch(() => '');
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* 代理或閘道的錯誤頁 */ }
    const retryAfter = Number.parseInt(res.headers.get('retry-after') ?? '', 10);
    return { status: res.status, body: parsed, retryAfter: Number.isFinite(retryAfter) ? retryAfter : null };
  };
}

const errorOf = reply => reply.body?.error ?? `http_${reply.status}`;
const detail = reply => [errorOf(reply), reply.body?.path, reply.body?.message].filter(Boolean).join(' ').slice(0, 200);

// 回覆分類（契約第 5 節）。回傳要做的事，由 #settle 執行
function classify(reply) {
  const { status } = reply, error = reply.body?.error;
  if (status === 200) return 'advance';
  if (status === 409 && error === 'gap') return 'reconcile';
  if (status === 409 && error === 'conflict') return 'block';
  if (status === 422 && error === 'unsupported_version') return 'pause';
  if (status === 400 || status === 422) return 'block';
  if (status === 401 || status === 403) return 'pause';
  if (status === 413) return 'shrink';
  return 'retry'; // 429、5xx、其他非預期狀態
}

export function createHermesSync({ store, transport, source, destination, settings = SYNC, limits = LIMITS,
  clock = { now: Date.now, setTimeout, clearTimeout }, random = Math.random, owner = randomUUID(), log = () => {} }) {
  const s = { ...SYNC, ...settings };
  const inFlight = new Map(); // run_uid → 推送中的 promise
  const timers = new Set(), waiters = new Set();
  const shrink = new Map(); // run_uid → 這批縮段後的每段筆數上限（413）
  const priority = new Map(); // run_uid → 分析目標到期時間
  let running = false, leased = false, paused = null, coalesce = null, retryTimer = null, stopping = null;
  let lastReport = 0, lastReconcile = 0, connectionError = null;

  const keyOf = row => ({ destination, source, uid: row.run_uid, runId: row.id });
  const after = (ms, fn) => {
    const timer = clock.setTimeout(() => { timers.delete(timer); fn(); }, Math.max(0, ms));
    timers.add(timer);
    return timer;
  };
  const cancel = timer => { if (timer) { clock.clearTimeout(timer); timers.delete(timer); } };
  const backoff = attempts => {
    const base = s.backoffS[Math.min(attempts, s.backoffS.length - 1)] * 1000;
    return Math.round(base * (0.8 + 0.4 * random()));
  };
  const wake = () => { for (const w of waiters) w(); };

  async function call(path, payload) {
    try {
      const reply = await transport(path, payload);
      connectionError = null;
      return reply;
    } catch (error) {
      if (!(error instanceof TransportError)) throw error;
      connectionError = error.message;
      return { status: 0, body: { error: 'unavailable', message: error.message }, retryAfter: null };
    }
  }

  // ---- 推送 ----

  function ready(row, now) {
    return !row.blocked && row.local_seq > row.synced_seq && !inFlight.has(row.run_uid) && !(row.next_retry_at > now);
  }

  function pump() {
    if (!running || !leased || paused) return;
    const now = clock.now();
    const rows = store.runs(destination, source);
    const urgent = uid => (priority.get(uid) ?? 0) > now;
    const queue = rows.filter(row => ready(row, now))
      .sort((a, b) => urgent(b.run_uid) - urgent(a.run_uid) || (a.updated_at ?? '').localeCompare(b.updated_at ?? ''));
    for (const row of queue) {
      if (inFlight.size >= s.maxInFlight) break;
      const job = push(row).catch(error => log('同步失敗', row.id, error)).finally(() => {
        inFlight.delete(row.run_uid);
        wake();
        pump();
      });
      inFlight.set(row.run_uid, job);
    }
    // 等退避的批次：到最早那一批的時間再排一次
    const next = Math.min(...rows.filter(r => !r.blocked && r.local_seq > r.synced_seq && r.next_retry_at > now).map(r => r.next_retry_at));
    cancel(retryTimer);
    retryTimer = Number.isFinite(next) ? after(next - now, () => { retryTimer = null; pump(); }) : null;
  }

  // 推一段：從游標下一筆起，依筆數與位元組分段後只送第一段，送完回 pump 讓別批輪到
  async function push(row) {
    const key = keyOf(row), slice = store.slice(row.id, row.synced_seq + 1);
    if (!slice) return;
    let body;
    try {
      const max = shrink.get(row.run_uid) ?? limits.maxEvents;
      [body] = buildRequests({ source, runUid: row.run_uid, run: slice.run, events: slice.events, fromSeq: row.synced_seq + 1,
        localSeq: slice.localSeq, limits: { ...limits, maxEvents: max } });
    } catch (error) {
      if (!(error instanceof ProjectionError)) throw error;
      store.block(key, `${error.code}${error.detail.path ? ` ${error.detail.path}` : ''}${error.detail.size ? ` ${error.detail.size}/${error.detail.limit} bytes` : ''}`);
      return;
    }
    if (!body) return;
    const reply = await call('/events', body);
    if (!running) return;
    await settle(key, row, body, slice.localSeq, reply);
  }

  async function settle(key, row, body, localSeq, reply) {
    const action = classify(reply), last = body.events.at(-1).seq, sent = body.events.length;
    if (action === 'advance') {
      const r = reply.body;
      if (r?.source !== source || r?.run_uid !== row.run_uid) return store.failed(key, '回覆的批次不符', clock.now() + backoff(row.attempts));
      if (r.synced_seq > localSeq) return reconcile([row]); // 遠端比本機新：可能本機被還原
      // 只承認這次送出的範圍：遠端多出來的部分還沒跟本機比對過
      store.advance(key, { synced: Math.min(r.synced_seq, last), remoteLocalSeq: r.source_local_seq,
        lastProgressAt: r.last_progress_at, lastContactAt: r.last_contact_at });
      shrink.delete(row.run_uid);
      return;
    }
    if (action === 'reconcile') return reconcile([row]);
    if (action === 'block') return store.block(key, detail(reply));
    if (action === 'pause') {
      paused = { reason: detail(reply), at: new Date(clock.now()).toISOString() };
      log('暫停同步', paused.reason);
      return;
    }
    if (action === 'shrink') {
      if (sent === 1) return store.block(key, `too_large ${reply.body?.size ?? '?'}/${reply.body?.limit ?? limits.maxBytes} bytes seq ${body.from_seq}`);
      shrink.set(row.run_uid, Math.max(1, Math.floor(sent / 2)));
      return;
    }
    const wait = reply.status === 429 && (reply.retryAfter ?? reply.body?.retry_after) != null
      ? (reply.retryAfter ?? reply.body.retry_after) * 1000 : backoff(row.attempts);
    store.failed(key, detail(reply), clock.now() + wait);
  }

  // ---- 對帳 ----

  // 送各批的本機最大序號，依遠端回覆調整游標。遠端沒這批或較少：下調游標從缺口補送。
  // 遠端比本機最新進度還多（本機被還原到同一 UID 的舊進度）：先核對共同前綴，再封鎖等人確認
  async function reconcile(rows) {
    for (let i = 0; i < rows.length; i += s.statusPageSize) {
      const page = rows.slice(i, i + s.statusPageSize);
      const reply = await call('/events/status', { schema_version: SCHEMA_VERSION, source,
        runs: page.map(r => ({ run_uid: r.run_uid, production_run_id: r.id, local_seq: r.local_seq })) });
      if (!running) return;
      if (reply.status !== 200) {
        const action = classify(reply);
        if (action === 'pause') paused = { reason: detail(reply), at: new Date(clock.now()).toISOString() };
        return;
      }
      if (paused) { log('連線恢復'); paused = null; }
      const remote = new Map((reply.body?.runs ?? []).map(r => [r.run_uid, r]));
      for (const sent of page) {
        const r = remote.get(sent.run_uid), row = store.runs(destination, source, sent.id); // 重讀本機，排除剛提交的事件
        if (!r || !row) continue;
        const key = keyOf(row);
        if (r.exists) store.contact(key, { remoteLocalSeq: r.source_local_seq, lastProgressAt: r.last_progress_at, lastContactAt: r.last_contact_at });
        if (!r.exists) { if (row.synced_seq > 0) store.lower(key, 0); continue; }
        if (r.synced_seq > row.local_seq || r.source_local_seq > row.local_seq) { await remoteAhead(key, row, r); continue; }
        if (r.synced_seq < row.synced_seq) store.lower(key, r.synced_seq);
      }
    }
    pump();
  }

  // 只重送遠端已有的範圍（逐筆比對），不把本機之後的事件接上去
  async function remoteAhead(key, row, remote) {
    let verdict = '共同前綴一致';
    const upto = Math.min(row.local_seq, remote.synced_seq);
    if (upto > 0) {
      const slice = store.slice(row.id, 1), events = slice.events.filter(e => e.seq <= upto);
      try {
        for (const body of buildRequests({ source, runUid: row.run_uid, run: slice.run, events, localSeq: slice.localSeq, limits })) {
          const reply = await call('/events', body);
          if (reply.status === 200) continue;
          verdict = `共同前綴不符：${detail(reply)}`;
          break;
        }
      } catch (error) {
        if (!(error instanceof ProjectionError)) throw error;
        verdict = `無法核對：${error.code}`;
      }
    }
    store.block(key, `remote_ahead 遠端 ${remote.synced_seq}／來源 ${remote.source_local_seq} > 本機 ${row.local_seq}，${verdict}`.slice(0, 200));
  }

  // 每 progressReportS 秒：續租、回報活動批的進度、掃描補漏；每 reconcileIntervalS 秒對帳所有納入的批次
  async function tick() {
    if (!running) return;
    try {
      leased = store.lease(destination, source, owner, s.leaseS * 1000);
      if (leased) {
        const now = clock.now(), rows = store.runs(destination, source);
        if (now - lastReconcile >= s.reconcileIntervalS * 1000) {
          lastReconcile = now;
          lastReport = now;
          await reconcile(rows);
        } else if (!paused && now - lastReport >= s.progressReportS * 1000) {
          lastReport = now;
          const active = rows.filter(r => !r.blocked && !TERMINAL.has(r.last_type));
          if (active.length) await reconcile(active);
        }
        pump();
      }
    } catch (error) {
      log('巡檢失敗', error);
    }
    if (running) after(s.progressReportS * 1000, tick);
  }

  return {
    // 啟動：記下納入界線、取得租約、立刻對帳一次（含已同步完成的批次）
    start() {
      if (running) return;
      running = true;
      stopping = null;
      store.ensureScope(source);
      lastReconcile = -Infinity;
      tick();
    },

    // 關閉：不再排新工作，等在途請求收尾，釋放計時器與租約。可重複呼叫
    stop() {
      if (stopping) return stopping;
      running = false;
      for (const timer of [...timers]) cancel(timer);
      coalesce = retryTimer = null;
      wake();
      stopping = Promise.allSettled([...inFlight.values()]).then(() => {
        if (leased) store.releaseLease(destination, source, owner);
        leased = false;
      });
      return stopping;
    },

    // 批次帳提交新事件後呼叫：第一個通知起最多 coalesceMs 就送，持續進件也不延後
    notify() {
      if (!running || coalesce) return;
      coalesce = after(s.coalesceMs, () => { coalesce = null; pump(); });
    },

    // 分析前補送：這批排到最前面，最多等 waitMs 到遠端確認 targetSeq。等不到也不取消背景補送
    async sync(runId, targetSeq, waitMs = s.waitMs) {
      const row = store.runs(destination, source, runId);
      if (!row) return this.status(runId);
      priority.set(row.run_uid, clock.now() + waitMs + s.coalesceMs);
      const target = Math.min(targetSeq ?? row.local_seq, row.local_seq);
      const done = () => { const r = store.runs(destination, source, runId); return !running || !r || r.blocked || paused || r.synced_seq >= target; };
      if (!done()) {
        const deadline = clock.now() + waitMs;
        pump();
        await new Promise(resolve => {
          const finish = () => { waiters.delete(check); cancel(timer); resolve(); };
          const check = () => { if (done()) finish(); };
          const timer = after(Math.max(0, deadline - clock.now()), finish);
          waiters.add(check);
          check();
        });
      }
      return this.status(runId);
    },

    // 看板用：本機最大序號對副本確認序號。只看本機知道的事，遠端的時效判斷在 Agent 的工具
    status(runId) {
      const row = runId ? store.runs(destination, source, runId) : null;
      const base = { enabled: true, configured: true, source, destination, running, leased, paused: paused?.reason ?? null,
        connection_error: connectionError };
      if (!runId) return base;
      if (!row) {
        const identity = store.identity(runId);
        return { ...base, production_run_id: runId, run_uid: identity?.run_uid ?? null, included: false, state: 'excluded' };
      }
      const behind = row.local_seq - row.synced_seq;
      const contactAge = row.last_contact_at ? clock.now() - Date.parse(row.last_contact_at) : Infinity;
      // 零事件的批次沒有東西可送，遠端也還沒有它：算追上第 0 筆，不虛構進度
      const state = row.blocked ? 'conflict' : behind > 0 ? 'behind'
        : row.local_seq > 0 && contactAge > s.staleAfterS * 1000 && !TERMINAL.has(row.last_type) ? 'unknown' : 'caught_up';
      return { ...base, production_run_id: row.id, run_uid: row.run_uid, included: true, state, local_seq: row.local_seq,
        synced_seq: row.synced_seq, behind_by: behind > 0 ? behind : null, remote_local_seq: row.remote_local_seq,
        last_progress_at: row.last_progress_at, last_contact_at: row.last_contact_at, blocked: row.blocked,
        error: row.blocked ?? row.last_error ?? paused?.reason ?? connectionError, attempts: row.attempts,
        next_retry_at: row.next_retry_at == null ? null : new Date(row.next_retry_at).toISOString() };
    },
  };
}
