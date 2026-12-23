// @ts-check
// 批次帳（P3-2，主企劃 7.4、8.1、9.4；CR-02、CR-05）：本機 SQLite 存批次快照、事件與待確認的 MES 交易。
// 瀏覽器不直接碰 MES，一律經過這裡（路由在 src/production-server.js）。
//
// 事件：瀏覽器送本機事件（開始、辨識、停線、恢復、終止、完成、改排），批次帳依寫入順序給 seq，
//   寫入前用 production-run.js 的 check 驗證，不合法就拒絕（CR-02）。同一個 event_id 只記一次。
// MES 寫入（publish_schedule、track_in、track_out、report_exception）：內容由批次帳照快照組，瀏覽器只說哪一道。
//   1. 認領：同一筆 SQLite 交易裡查 event_id。沒有就先用 check 試算確認後的事件，合法才記一筆待確認交易；
//      已有就用原內容重送。同一個 event_id 同時只放行一個執行者（lease），其他人拿到 in_flight 或原結果。
//   2. 呼叫 MES。
//   3. 確認：同一筆 SQLite 交易裡結清交易、寫入 mes.* 事件。事件當下不合法（停線了、改版了、批次結束了）
//      就只結清、不寫事件，下次同一個 event_id 再來時再試寫，不再打 MES。
//      MES 拒絕：刪掉這筆交易（MES 沒記，條件對了可以再送）。結果未知（MesError）：交易留著，記下第幾次與
//      下次可重試的時間；次數用完拒絕自動重試，只收手動重試。次數存在帳上，重整與重啟都不歸零（CR-05）。
// 履歷副本（P5-3）：建批時同一筆交易給一個 UUID（run_identity），還沒啟用同步也給，重啟不重配。
//   事件提交後才通知 subscribe 的監聽者（Hermes 同步服務），回滾或重送不通知。游標與納入範圍在 sync-store.js。
import { scheduleId, trackingId } from '../../src/domain/event-ids.js';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { MesError, WRITES, businessKey, finalReceipt } from '../mes/contract.js';
import { ORDERS } from '../../src/config.js';
import { verifyPlan } from '../../src/plan-approval.js';
import { sameWorkOrder } from '../../src/work-order.js';
import { DEFAULT_SETTINGS, belongs, check, foldRun } from '../../src/production-run.js';

const SCHEMA = `
create table if not exists runs (id text primary key, day text not null, created_at text not null, snapshot text not null);
create table if not exists events (production_run_id text not null, seq integer not null, event_id text not null unique,
  type text not null, body text not null, primary key (production_run_id, seq));
create table if not exists transactions (event_id text primary key, production_run_id text not null, method text not null,
  business text not null, request text not null, state text not null, attempts integer not null,
  max_attempts integer not null, backoff_ms text not null, lease_until integer, next_retry_at integer, last_error text, result text, event_seq integer,
  created_at text not null, updated_at text not null);
-- 依批次查交易（單批、未決、head、備份逐批）不整表掃描；舊檔開啟時補建，舊版程式照樣讀寫
create index if not exists transactions_by_run on transactions (production_run_id);
create table if not exists approvals (approval_id text primary key, production_run_id text not null, draft_id text not null,
  draft_revision integer not null, digest text not null, created_at text not null);
create table if not exists work_orders (source text not null, external_id text not null, version integer not null, body text not null,
  primary key (source, external_id, version));
create table if not exists run_identity (production_run_id text primary key, run_uid text not null unique, origin text not null,
  created_at text not null);
`;
// 瀏覽器能直接寫的事件；mes.* 與 schedule.published 只由 MES 確認產生
const LOCAL = new Set(['production.started', 'recognition.completed', 'interlock.raised', 'intervention.recorded',
  'production.resumed', 'production.terminated', 'production.completed', 'schedule.revised']);
// MES 寫入確認後記哪一種事件；report_exception 只記在交易上，不影響進度
const CONFIRMS = { publish_schedule: 'schedule.published', track_in: 'mes.track_in', track_out: 'mes.track_out' };
const READS = ['get_work_order', 'get_dispatch', 'get_genealogy'];

const fail = (code, extra) => ({ ok: false, code, ...extra });
// 寫入失敗在就緒檢查算多久：生產中 runner 每 2 秒重試，磁碟一直滿就一直更新；閒置沒有寫入就看不出來
const WRITE_FAULT_MS = 60_000;
const NEWEST = 'order by created_at desc, id desc'; // 歷史清單與最新批次共用：建立時間新的在前，同時建立的代號大的在前
const ymd = date => [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(n => String(n).padStart(2, '0')).join('');

/** @typedef {import('../../src/contracts/production.js').Ledger} Ledger */

/** @implements {Ledger} */
export class ProductionLedger {
  #db; #mes; #adapter; #now; #leaseMs; #lastSyncAt = null; #listeners = new Set();
  /** @type {{ at: number, message: string } | null} */
  #writeFault = null;

  // mes：services/mes 的 Adapter；timeoutMs 是它的單次逾時，lease 比它多 leaseMarginMs，執行者當掉時別人才接得手
  /** @param {{ path?: string, mes?: any, adapter?: string, timeoutMs?: number, leaseMarginMs?: number, now?: () => number }} [options] */
  constructor({ path = ':memory:', mes, adapter = 'mock', timeoutMs = DEFAULT_SETTINGS.mes.timeoutMs, leaseMarginMs = 1000,
    now = Date.now } = {}) {
    this.#db = new DatabaseSync(path);
    this.#db.exec('pragma journal_mode = wal; pragma busy_timeout = 5000;');
    this.#db.exec(SCHEMA);
    this.#mes = mes;
    this.#adapter = adapter;
    this.#now = now;
    this.#leaseMs = timeoutMs + leaseMarginMs;
  }

  close() { this.#db.close(); }

  // 監聽已提交的新事件：fn(production_run_id, seq)。回傳取消函式。監聽者出錯不影響生產
  subscribe(fn) {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  #committed(id, reply) {
    if (!reply?.ok || reply.replayed || !reply.event) return reply;
    for (const fn of this.#listeners) {
      try { fn(id, reply.event.seq); } catch { /* 同步服務的問題不能擋生產 */ }
    }
    return reply;
  }

  identity(id) {
    return this.#row('select run_uid, origin from run_identity where production_run_id = ?', id) ?? null;
  }

  // 核准的方案能不能建批（P7-1）：伺服器重算，再對帳上的核准紀錄與工單。只檢查，不寫入。
  // 同一個核准已經建過批時回 { ok: true, replayed: 批次代號 }
  verifyPlan(input) {
    const { approval } = input ?? {}, seen = this.#row('select * from approvals where approval_id = ?', String(approval?.id));
    if (seen) return seen.digest === digestOf(input) ? { ok: true, replayed: seen.production_run_id }
      : fail('approval_conflict', { message: '同一個核准編號送了不同的內容' });
    const checked = verifyPlan(input);
    if (!checked.ok) return checked;
    const { n } = this.#row('select max(draft_revision) as n from approvals where draft_id = ?', approval.draftId);
    if (n !== null && n > approval.draftRevision)
      return fail('stale_plan', { message: `草稿第 ${n} 版已經核准過，不能再用第 ${approval.draftRevision} 版，請重新比較方案` });
    const w = approval.workOrder;
    const known = w && this.#row('select body from work_orders where source = ? and external_id = ? and version = ?', w.source, w.externalId, w.version);
    if (known && !sameWorkOrder(JSON.parse(known.body), w))
      return fail('work_order_conflict', { message: `工單 ${w.externalId} 第 ${w.version} 版的內容和之前收到的不同` });
    return checked;
  }

  // 建批次：input 是 newRun 的結果去掉 id 與 date（另可帶 layout、resources），批次帳給代號 prod-YYYYMMDD-NNN。
  // 帶 approval 的先重算核對；重送同一個核准回原來那一批。瀏覽器走的路由一定要帶（production-server.js）
  // input 來自外部 JSON：型別是預期的形狀，下面的執行時檢查照樣要做
  /** @param {import('../../src/contracts/production.js').BatchInput} input */
  createRun(input) {
    const first = input?.revisions?.[0];
    if (typeof input?.orderId !== 'string' || input.revisions.length !== 1 || !Array.isArray(first?.operations)
      || !Number.isInteger(first.durationTicks)) return fail('bad_request', { message: '要有 orderId 與第 1 版 operations、durationTicks' });
    if (!Object.hasOwn(ORDERS, input.orderId)) return fail('unknown_order', { message: `沒有訂單 ${input.orderId}` });
    if (new Set(first.operations.map(op => op.id)).size !== first.operations.length)
      return fail('repeated_operation', { message: '工序 ID 重複，目前不支援返工路線' });
    const created = new Date(this.#now()), day = ymd(created), { approval } = input;
    const out = this.#transaction(() => {
      const checked = approval ? this.verifyPlan(input) : { ok: true };
      if (!checked.ok) return checked;
      if (checked.replayed) return { ok: true, run: this.#load(checked.replayed).run, replayed: true };
      const { n } = this.#row('select count(*) as n from runs where day = ?', day);
      const id = `prod-${day}-${String(n + 1).padStart(3, '0')}`;
      const { layout = input.layout, resources = input.resources } = checked;
      /** @type {import('../../src/contracts/production.js').Run} */
      const run = { ...input, ...(layout && { layout }), ...(resources && { resources }), id, date: day, createdAt: created.toISOString(), settings: input.settings ?? DEFAULT_SETTINGS,
        scenario: input.scenario ?? { name: 'normal', seed: 1, inject: [] },
        revisions: [{ ...first, revision: 1, effectiveSeq: 1, effectiveTick: 0, isolate: [] }] };
      this.#db.prepare('insert into runs values (?, ?, ?, ?)').run(id, day, run.createdAt, JSON.stringify(run));
      this.#db.prepare(`insert into run_identity values (?, ?, 'new', ?)`).run(id, randomUUID(), run.createdAt);
      if (approval) {
        this.#db.prepare('insert into approvals values (?, ?, ?, ?, ?, ?)')
          .run(approval.id, id, approval.draftId, approval.draftRevision, digestOf(input), run.createdAt);
        const w = approval.workOrder;
        if (w) this.#db.prepare('insert or ignore into work_orders values (?, ?, ?, ?)').run(w.source, w.externalId, w.version, JSON.stringify(w));
      }
      return { ok: true, run };
    });
    if (out.ok && !out.replayed) this.#mes.inject?.(out.run.id, out.run.scenario.inject ?? []); // 情境的 mes_timeout、late 只有 MockMes 收
    return out;
  }

  // 歷史清單：每一批都要摺疊才知道狀態，批數多時很慢。只要接回最新一批的用 latestRunId
  listRuns() {
    return this.#db.prepare(`select id from runs ${NEWEST}`).all().map(({ id }) => {
      const { run, state } = this.getRun(id);
      return { id, orderId: run.orderId, createdAt: run.createdAt, status: state.status, revision: state.revision,
        done: state.done.length, pending: state.pending.length };
    });
  }

  // 單批：快照、事件（依 seq）、所有 MES 交易、摺疊後的狀態
  getRun(id) {
    const loaded = this.#load(id);
    if (!loaded) return null;
    const transactions = this.#db.prepare('select * from transactions where production_run_id = ? order by created_at, event_id')
      .all(id).map(transactionView);
    return { ...loaded, transactions, state: this.#fold(loaded) };
  }

  // 最新一批的代號，空帳是 null。只查批次表，不讀事件也不摺疊（開頁、服務重啟接回用）
  latestRunId() {
    return this.#row(`select id from runs ${NEWEST} limit 1`)?.id ?? null;
  }

  // 最新一批的代號與版本。事件或交易有變動 version 就不同；跟隨畫面每次輪詢都查，所以不摺疊
  head() {
    const id = this.latestRunId();
    if (!id) return null;
    const { seq } = this.#row('select coalesce(max(seq), 0) as seq from events where production_run_id = ?', id);
    const t = this.#row(`select count(*) as n, coalesce(sum(attempts), 0) as attempts, coalesce(sum(state = 'confirmed'), 0) as confirmed
      from transactions where production_run_id = ?`, id);
    return { id, version: [id, seq, t.n, t.attempts, t.confirmed].join(':') };
  }

  status() {
    const { n } = this.#row(`select count(*) as n from transactions where state in ('pending', 'running')`);
    return { adapter: this.#adapter, lastSyncAt: this.#lastSyncAt, pending: n };
  }

  // 最近一次寫入失敗 { at, message }，給就緒檢查（server/index.js）。之後真的寫進東西就清掉
  writeFailure() {
    const fault = this.#writeFault;
    return fault && this.#now() - fault.at < WRITE_FAULT_MS ? { at: iso(fault.at), message: fault.message } : null;
  }

  // 本機事件。body 是 makeEvent 的結果（seq、批次、訂單以批次帳為準）；schedule.revised 另帶 plan：
  //   { revision, operations, durationTicks, isolate }，跟事件同一筆交易寫進快照
  appendEvent(id, body) {
    return this.#committed(id, this.#appendLocal(id, body));
  }

  #appendLocal(id, body) {
    if (!LOCAL.has(body?.type)) return fail('not_local', { message: `${body?.type} 不能由瀏覽器寫入` });
    if (typeof body.event_id !== 'string' || !body.event_id.startsWith(`${id}:`) || !Number.isInteger(body.sim_tick))
      return fail('bad_request', { message: 'event_id 要以批次代號開頭，sim_tick 要是整數' });
    // 同日同配方的兩批刻同一個碼，光看讀值分不出來：截圖編號就是這一次辨識的事件 ID，不同就是別批或別次拍的
    const capture = body.type === 'recognition.completed' ? body.reading?.capture : null;
    if (capture && capture.id !== body.event_id) return fail('foreign_capture', { message: `截圖 ${capture.id} 不屬於這一次辨識` });
    return this.#transaction(() => {
      const loaded = this.#load(id);
      if (!loaded) return fail('not_found');
      const seen = this.#row('select body from events where event_id = ?', body.event_id);
      if (seen) {
        const event = JSON.parse(seen.body);
        return event.type === body.type ? { ok: true, event, replayed: true } : fail('conflict');
      }
      const { plan, seq, ...fields } = body;
      let { run } = loaded;
      if (body.type === 'schedule.revised') {
        if (!Array.isArray(plan?.operations)) return fail('bad_request', { message: 'schedule.revised 要帶 plan' });
        const next = (this.#fold(loaded).seq) + 1;
        run = { ...run, revisions: [...run.revisions, { ...plan, effectiveSeq: next, effectiveTick: body.sim_tick }] };
        Object.assign(fields, { revision: plan.revision, schedule_revision: plan.revision });
        const moved = this.#unapplied(id).find(request => !keeps(plan, request));
        if (moved) return fail('history_changed', { operation_id: moved.operation_id });
      }
      const result = this.#append({ ...loaded, run }, fields);
      if (result.ok && run !== loaded.run) this.#db.prepare('update runs set snapshot = ? where id = ?').run(JSON.stringify(run), id);
      return result;
    });
  }

  // 代打 MES。寫入的 body：publish_schedule { revision? }、track_in / track_out { operation_id }、
  //   report_exception { event_id, operation_id, result, reason }；manual: true 是手動重試，不受次數與間隔限制。
  // 讀取的 body：get_dispatch { operation_id, revision? }、get_genealogy { piece }、get_work_order {}；讀取不記帳。
  async callMes(id, method, body = {}) {
    if (READS.includes(method)) return this.#read(id, method, body);
    if (!WRITES.includes(method)) return fail('bad_request', { message: `沒有 ${method}` });
    const claim = this.#claim(id, method, body);
    if (!claim.call) return this.#committed(id, claim.reply);
    const { request, attempt } = claim;
    let result;
    try {
      result = finalReceipt(request, await this.#mes[method]({ ...request, occurred_at: new Date(this.#now()).toISOString() }));
    } catch (error) {
      const reply = this.#release(request.event_id, attempt, error);
      if (!(error instanceof MesError)) throw error;
      return reply;
    }
    this.#lastSyncAt = new Date(this.#now()).toISOString();
    return result.ok ? this.#committed(id, this.#confirm(request.event_id, result)) : this.#rejected(request.event_id, attempt, result);
  }

  async #read(id, method, body) {
    const loaded = this.#load(id);
    if (!loaded) return fail('not_found');
    const { run } = loaded, state = this.#fold(loaded);
    const args = { get_work_order: [run.orderId], get_genealogy: [id, body.piece],
      get_dispatch: [id, body.revision ?? state.revision, body.operation_id] }[method];
    try {
      const result = await this.#mes[method](...args);
      this.#lastSyncAt = new Date(this.#now()).toISOString();
      return result.ok ? result : { ...result, source: 'mes' };
    } catch (error) {
      if (error instanceof MesError) return fail(error.code, { message: error.message });
      throw error;
    }
  }

  // 認領執行權。回 { call: true, request, attempt } 要打 MES，或 { call: false, reply } 直接回覆
  #claim(id, method, body) {
    return this.#transaction(() => {
      const loaded = this.#load(id);
      if (!loaded) return { call: false, reply: fail('not_found') };
      const state = this.#fold(loaded), built = this.#request(loaded.run, state, method, body);
      if (!built.ok) return { call: false, reply: built };
      const { request } = built, now = this.#now();
      const row = this.#row('select * from transactions where event_id = ?', request.event_id);
      const business = businessKey(method, request);
      if (row && (row.method !== method || (method === 'report_exception' && row.business !== business)))
        return { call: false, reply: fail('conflict') };
      if (row?.state === 'confirmed') return { call: false, reply: this.#applyConfirmed(row.event_id) };
      if (row) {
        const view = transactionView(row);
        if (row.state === 'running' && row.lease_until > now) return { call: false, reply: fail('in_flight', { transaction: view }) };
        if (!body.manual && view.exhausted) return { call: false, reply: fail('retries_exhausted', { transaction: view }) };
        if (!body.manual && row.next_retry_at > now) return { call: false, reply: fail('retry_later', { transaction: view }) };
        const attempt = row.attempts + 1;
        this.#db.prepare(`update transactions set state = 'running', attempts = ?, lease_until = ?, updated_at = ?
          where event_id = ?`).run(attempt, now + this.#leaseMs, iso(now), row.event_id);
        return { call: true, request: JSON.parse(row.request), attempt }; // 原內容重送，用原 ID 核對
      }
      // 新交易：確認後要記的事件現在就得合法，否則不打 MES（停線中不送新的報工）
      const type = CONFIRMS[method];
      if (type) {
        const reason = this.#problem(loaded.run, state, this.#confirmation(type, request, state));
        if (reason) return { call: false, reply: fail(reason) };
      }
      // 重試設定在建交易時定下來，之後改批次設定不影響已在跑的交易
      const { retries, backoffMs } = loaded.run.settings.mes;
      this.#db.prepare(`insert into transactions (event_id, production_run_id, method, business, request, state, attempts,
        max_attempts, backoff_ms, lease_until, created_at, updated_at) values (?, ?, ?, ?, ?, 'running', 1, ?, ?, ?, ?, ?)`)
        .run(request.event_id, id, method, business, JSON.stringify(request), 1 + retries, JSON.stringify(backoffMs),
          now + this.#leaseMs, iso(now), iso(now));
      return { call: true, request, attempt: 1 };
    });
  }

  // MES 寫入的內容由快照組：同一道工序每次都一樣，重送才不會變成 conflict
  #request(run, state, method, body) {
    const base = { production_run_id: run.id, order_id: run.orderId };
    if (method === 'publish_schedule') {
      const revision = run.revisions.find(r => r.revision === (body.revision ?? state.revision));
      if (!revision) return fail('unknown_revision');
      return { ok: true, request: { ...base, event_id: scheduleId(run.id, revision.revision),
        schedule_revision: revision.revision, operations: revision.operations } };
    }
    const op = run.revisions.find(r => r.revision === state.revision).operations.find(o => o.id === body.operation_id);
    if (!op) return fail('unknown_operation');
    const common = { ...base, schedule_revision: state.revision, operation_id: op.id, piece: op.piece, station: op.station };
    // 進站帶最後一次辨識；人工放行的話也帶放行（操作人、理由），MES 履歷保留原讀值與放行依據
    if (method === 'track_in') {
      const { recognitions, release } = state.operations[op.id], last = recognitions.at(-1);
      const recognition = last && { result: last.result, attempt: last.attempt, event_id: last.event_id,
        ...(release && { release: { event_id: release.event_id, operator: release.operator, note: release.note } }) };
      return { ok: true, request: { ...common, event_id: trackingId(run.id, op.id, method), sim_tick: op.start,
        recognition: recognition ?? null } };
    }
    if (method === 'track_out') return { ok: true, request: { ...common, event_id: trackingId(run.id, op.id, method), sim_tick: op.end } };
    if (typeof body.event_id !== 'string' || !body.event_id.startsWith(`${run.id}:`) || typeof body.result !== 'string')
      return fail('bad_request', { message: 'report_exception 要帶批次開頭的 event_id 與 result' });
    return { ok: true, request: { ...common, event_id: body.event_id, sim_tick: state.tick, result: body.result,
      reason: body.reason ?? null } };
  }

  // MES 確認後要記的事件（seq 由 #append 給）
  #confirmation(type, request, state) {
    const event = { type, event_id: request.event_id, production_run_id: request.production_run_id,
      order_id: request.order_id, schedule_revision: request.schedule_revision };
    if (type === 'schedule.published') return { ...event, sim_tick: state.tick };
    return { ...event, operation_id: request.operation_id, station: request.station, sim_tick: request.sim_tick };
  }

  // MES 確認：結清交易並在同一筆 SQLite 交易裡寫事件
  #confirm(eventId, result) {
    return this.#transaction(() => {
      const now = this.#now();
      this.#db.prepare(`update transactions set state = 'confirmed', result = ?, lease_until = null, next_retry_at = null,
        last_error = null, updated_at = ? where event_id = ? and state != 'confirmed'`)
        .run(JSON.stringify(result), iso(now), eventId);
      return this.#applyConfirmed(eventId);
    });
  }

  // 已確認的交易補寫事件（只寫一次）。現在不合法就只回原結果與原因，不推進
  #applyConfirmed(eventId) {
    const row = this.#row('select * from transactions where event_id = ?', eventId);
    const result = JSON.parse(row.result), type = CONFIRMS[row.method];
    if (row.event_seq != null) {
      const stored = this.#row('select body from events where production_run_id = ? and seq = ?', row.production_run_id, row.event_seq);
      return { ok: true, result, event: JSON.parse(stored.body), applied: true, replayed: true };
    }
    if (!type) return { ok: true, result, event: null, applied: false };
    const loaded = this.#load(row.production_run_id), request = JSON.parse(row.request), state = this.#fold(loaded);
    // 停線中確認、之後改了版：新版裡這道工序站點與時刻沒變，報工的事實照樣成立，以生效版本入帳
    const now = loaded.run.revisions.find(r => r.revision === state.revision);
    const revision = type !== 'schedule.published' && keeps(now, request) ? state.revision : request.schedule_revision;
    const event = { ...this.#confirmation(type, { ...request, schedule_revision: revision }, state),
      transaction_id: result.transaction_id };
    const appended = this.#append(loaded, event);
    if (!appended.ok) return { ok: true, result, event: null, applied: false, reason: appended.code };
    this.#db.prepare('update transactions set event_seq = ? where event_id = ?').run(appended.event.seq, eventId);
    return { ok: true, result, event: appended.event, applied: true };
  }

  // MES 拒絕：這筆沒記帳，刪掉交易，條件對了可以用同一個 ID 再送
  #rejected(eventId, attempt, result) {
    this.#db.prepare(`delete from transactions where event_id = ? and state = 'running' and attempts = ?`).run(eventId, attempt);
    return { ...result, source: 'mes' };
  }

  // 結果未知：交易留著。只有還握著執行權的那一次能改它，晚到的舊執行者不會蓋掉別人的結果
  #release(eventId, attempt, error) {
    return this.#transaction(() => {
      const row = this.#row('select * from transactions where event_id = ?', eventId);
      if (row?.state !== 'running' || row.attempts !== attempt) return fail(error.code ?? 'unavailable', { message: error.message });
      const backoffMs = JSON.parse(row.backoff_ms), now = this.#now();
      const next = attempt < row.max_attempts ? now + backoffMs[Math.min(attempt, backoffMs.length) - 1] : null;
      this.#db.prepare(`update transactions set state = 'pending', lease_until = null, next_retry_at = ?, last_error = ?,
        updated_at = ? where event_id = ?`).run(next, error.code ?? 'unavailable', iso(now), eventId);
      return fail(error.code ?? 'unavailable', { message: error.message,
        transaction: transactionView(this.#row('select * from transactions where event_id = ?', eventId)) });
    });
  }

  // 寫一筆事件：seq 接在最後一筆後面，屬於這批的生效版本，而且 check 通過
  #append(loaded, fields) {
    const state = this.#fold(loaded);
    if (state.fault) return fail('ledger_fault', { fault: state.fault });
    const event = { ...fields, seq: state.seq + 1, production_run_id: loaded.run.id, order_id: loaded.run.orderId };
    const reason = this.#problem(loaded.run, state, event);
    if (reason) return fail(reason);
    this.#db.prepare('insert into events values (?, ?, ?, ?, ?)')
      .run(loaded.run.id, event.seq, event.event_id, event.type, JSON.stringify(event));
    return { ok: true, event };
  }

  // MES 已確認、帳上還沒入的報工（停線中才回來的）：改排時要當成已報工，不能改它的站點與時刻
  #unapplied(id) {
    return this.#db.prepare(`select request from transactions where production_run_id = ? and state = 'confirmed'
      and event_seq is null and method in ('track_in', 'track_out')`).all(id).map(r => JSON.parse(r.request));
  }

  #problem(run, state, event) {
    const kind = belongs(run, { ...event, seq: state.seq + 1 });
    return kind === 'current' ? check(run, state, { ...event, seq: state.seq + 1 }) : kind;
  }

  #load(id) {
    const row = this.#row('select snapshot from runs where id = ?', id);
    if (!row) return null;
    const events = this.#db.prepare('select body from events where production_run_id = ? order by seq').all(id)
      .map(r => JSON.parse(r.body));
    return { run: JSON.parse(row.snapshot), events };
  }

  #fold({ run, events }) {
    const pending = this.#db.prepare(`select * from transactions where production_run_id = ? and state in ('pending', 'running')
      order by created_at, event_id`).all(run.id).map(transactionView);
    return foldRun(run, events, { pending });
  }

  #row(sql, ...params) { return this.#db.prepare(sql).get(...params); }

  // 同步函式包成一筆 begin immediate 交易：共用同一個檔的連線也一次只有一個寫入者。
  // 磁碟滿時 SQLite 會自己回復整筆交易，這時再 rollback 會丟 cannot rollback，把空間不足蓋掉。
  // 沒寫東西的交易在磁碟滿時照樣成功，所以要有列真的寫進去才算恢復
  #transaction(fn) {
    const before = this.#changes();
    try {
      this.#db.exec('begin immediate');
      const result = fn();
      this.#db.exec('commit');
      if (this.#changes() > before) this.#writeFault = null;
      return result;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('rollback');
      this.#writeFault = { at: this.#now(), message: error.message };
      throw error;
    }
  }

  #changes() { return this.#row('select total_changes() as n').n; }
}

const digestOf = input => createHash('sha256').update(JSON.stringify(input)).digest('hex');
const iso = ms => new Date(ms).toISOString();
// 這一版還保有這筆報工的工序：同工件、同站、進站是加工起點、出站是加工終點。隔離件不算
function keeps(revision, request) {
  if ((revision.isolate ?? []).some(x => x.piece === request.piece)) return true;
  const op = revision.operations.find(o => o.id === request.operation_id);
  const tick = request.event_id === trackingId(request.production_run_id, request.operation_id, 'track_out') ? op?.end : op?.start;
  return !!op && op.piece === request.piece && op.station === request.station && tick === request.sim_tick;
}

// 給瀏覽器看的交易：第幾次、還剩幾次、下次可重試的時間、用完了沒
function transactionView(row) {
  return { event_id: row.event_id, method: row.method, state: row.state, attempts: row.attempts,
    retries_left: Math.max(0, row.max_attempts - row.attempts),
    exhausted: row.state === 'pending' && row.attempts >= row.max_attempts,
    next_retry_at: row.next_retry_at == null ? null : iso(row.next_retry_at), last_error: row.last_error,
    result: row.result ? JSON.parse(row.result) : null, event_seq: row.event_seq, created_at: row.created_at, updated_at: row.updated_at };
}
