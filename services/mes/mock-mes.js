// MockMes（P3-1，主企劃 8.2）：本機 SQLite 的 MES，存工單、各版派工與生產實績。規則見 contract.js。
// 三張示範工單從 ORDERS 產生。情境可注入 mes_timeout 與 late：指定工序的指定呼叫照常寫入，回應延後；
// 延後超過 timeoutMs 就丟 timeout，跟真實 MES「已提交但回應沒回來」一樣，重送同一個 event_id 會拿到原結果。
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { ORDERS } from '../../src/config.js';
import { MesError, businessKey, requireFields } from './contract.js';

const SCHEMA = `
create table if not exists work_orders (order_id text primary key, recipe_id text not null, recipe_version text not null,
  recipe_code text not null, quantity integer not null, due_minutes integer not null);
create table if not exists schedules (production_run_id text not null, revision integer not null, order_id text not null,
  event_id text not null, primary key (production_run_id, revision));
create table if not exists operations (production_run_id text not null, revision integer not null, operation_id text not null,
  piece text not null, step text not null, step_index integer not null, station text not null,
  start_tick integer not null, end_tick integer not null, primary key (production_run_id, revision, operation_id));
create table if not exists records (record integer primary key autoincrement, event_id text not null unique,
  method text not null, business text not null, production_run_id text not null, schedule_revision integer not null,
  operation_id text, piece text, station text, sim_tick integer, detail text, result text);
`;
const KIND = { track_in: 'track_in', track_out: 'track_out', report_exception: 'exception' };
const reject = code => ({ ok: false, code });

export class MockMes {
  #db; #timeoutMs; #faults = new Map(); #rejects = new Map();

  // path 用 ':memory:' 或檔案；timeoutMs 是單次呼叫的逾時（主企劃預設 3 秒）
  constructor({ path = ':memory:', timeoutMs = 3000 } = {}) {
    this.#db = new DatabaseSync(path);
    this.#timeoutMs = timeoutMs;
    this.#db.exec('pragma journal_mode = wal; pragma busy_timeout = 5000;');
    this.#db.exec(SCHEMA);
    const seed = this.#db.prepare('insert or ignore into work_orders values (?, ?, ?, ?, ?, ?)');
    for (const o of Object.values(ORDERS)) seed.run(o.id, o.recipe.id, o.recipe.version, o.recipe.code, o.quantity, o.dueMinutes);
  }

  close() { this.#db.close(); }

  // 情境注入（只有 MockMes 有）：injections 是情境的 inject，這裡只看 mes_timeout、late 與 schedule_reject，
  //   { kind, at: { piece, step }, call: 'track_in' | 'track_out' | 'get_dispatch' | 'report_exception', times = 1, delay_ms }
  // 前 times 次呼叫延後 delay_ms 回應（mes_timeout 預設是逾時的兩倍，late 預設是逾時的一半：慢但趕得上）。times 大於重試次數就是一直失敗。
  //   { kind: 'schedule_reject', revision, times = 1 }：前 times 次發布第 revision 版派工回 schedule_rejected（P3-6 改排被拒）
  inject(production_run_id, injections) {
    const faults = injections.filter(i => i.kind === 'mes_timeout' || i.kind === 'late').map(i => ({
      ...i, times: i.times ?? 1, hits: 0, delay: i.delay_ms ?? this.#timeoutMs * (i.kind === 'mes_timeout' ? 2 : 0.5) }));
    this.#faults.set(production_run_id, faults);
    this.#rejects.set(production_run_id, injections.filter(i => i.kind === 'schedule_reject').map(i => ({ ...i, times: i.times ?? 1, hits: 0 })));
  }

  async get_work_order(order_id) {
    const o = this.#row('select * from work_orders where order_id = ?', order_id);
    if (!o) return reject('not_found');
    return { ok: true, order_id: o.order_id, recipe: { id: o.recipe_id, version: o.recipe_version, code: o.recipe_code },
      quantity: o.quantity, due_minutes: o.due_minutes };
  }

  async get_dispatch(production_run_id, schedule_revision, operation_id) {
    const result = this.#dispatch(production_run_id, schedule_revision, operation_id);
    return this.#respond('get_dispatch', production_run_id, operation_id, result);
  }

  async get_genealogy(production_run_id, piece) {
    if (!this.#latest(production_run_id)) return reject('unknown_run');
    const rows = this.#db.prepare(`select * from records where production_run_id = ? and piece = ?
      and method in ('track_in', 'track_out', 'report_exception') order by record`).all(production_run_id, piece);
    return { ok: true, production_run_id, piece, records: rows.map(r => ({
      transaction_id: transactionId(r.record), event_id: r.event_id, kind: KIND[r.method], operation_id: r.operation_id,
      station: r.station, sim_tick: r.sim_tick, schedule_revision: r.schedule_revision, ...JSON.parse(r.detail) })) };
  }

  async publish_schedule(event) {
    return this.#write('publish_schedule', event, () => {
      if (!this.#row('select 1 from work_orders where order_id = ?', event.order_id)) return 'not_found';
      const latest = this.#latest(event.production_run_id);
      if (latest && event.schedule_revision <= latest.revision) return 'stale_revision';
      const reject = this.#rejects.get(event.production_run_id)?.find(r => r.revision === event.schedule_revision && r.hits < r.times);
      if (reject) { reject.hits++; return 'schedule_rejected'; }
      this.#db.prepare('insert into schedules values (?, ?, ?, ?)')
        .run(event.production_run_id, event.schedule_revision, event.order_id, event.event_id);
      const op = this.#db.prepare('insert into operations values (?, ?, ?, ?, ?, ?, ?, ?, ?)');
      for (const o of event.operations)
        op.run(event.production_run_id, event.schedule_revision, o.id, o.piece, o.step, o.index, o.station, o.start, o.end);
      return null;
    });
  }

  async track_in(event) {
    const result = this.#write('track_in', event, () => this.#operationProblem(event) ?? this.#trackInProblem(event));
    return this.#respond('track_in', event.production_run_id, event.operation_id, result);
  }

  async track_out(event) {
    const result = this.#write('track_out', event, () => this.#operationProblem(event)
      ?? (!this.#tracked('track_in', event) ? 'not_tracked_in' : this.#tracked('track_out', event) ? 'already_tracked_out' : null));
    return this.#respond('track_out', event.production_run_id, event.operation_id, result);
  }

  async report_exception(event) {
    const result = this.#write('report_exception', event, () => this.#operationProblem(event));
    return this.#respond('report_exception', event.production_run_id, event.operation_id, result);
  }

  // 寫入：同一筆 SQLite 交易裡先查 event_id，新 ID 才檢查、寫入。begin immediate 讓共用同一個檔的連線也只有一個寫入者
  #write(method, event, problem) {
    requireFields(method, event);
    const business = businessKey(method, event);
    this.#db.exec('begin immediate');
    try {
      const seen = this.#row('select record, business, result from records where event_id = ?', event.event_id);
      let result;
      if (seen) result = seen.business === business ? { ...JSON.parse(seen.result), replayed: true } : reject('conflict');
      else {
        const code = problem();
        result = code ? reject(code) : this.#record(method, event, business);
      }
      this.#db.exec(result.ok ? 'commit' : 'rollback');
      return result;
    } catch (error) {
      this.#db.exec('rollback');
      throw error;
    }
  }

  #record(method, event, business) {
    const detail = method === 'track_in' ? { recognition: event.recognition }
      : method === 'report_exception' ? { result: event.result, reason: event.reason ?? null } : {};
    const { lastInsertRowid } = this.#db.prepare(`insert into records (event_id, method, business, production_run_id,
      schedule_revision, operation_id, piece, station, sim_tick, detail) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(event.event_id, method, business, event.production_run_id, event.schedule_revision, event.operation_id ?? null,
        event.piece ?? null, event.station ?? null, event.sim_tick ?? null, JSON.stringify(detail));
    const result = { ok: true, event_id: event.event_id, transaction_id: transactionId(lastInsertRowid) };
    this.#db.prepare('update records set result = ? where record = ?').run(JSON.stringify(result), lastInsertRowid);
    return result;
  }

  #dispatch(run, revision, operation_id) {
    const problem = this.#revisionProblem(run, revision);
    if (problem) return reject(problem);
    const op = this.#operation(run, revision, operation_id);
    if (!op) return reject('unknown_operation');
    const { order_id } = this.#latest(run);
    return { ok: true, production_run_id: run, schedule_revision: revision, order_id,
      recipe_code: this.#row('select recipe_code from work_orders where order_id = ?', order_id).recipe_code,
      operation: { id: op.operation_id, piece: op.piece, step: op.step, index: op.step_index, station: op.station,
        start: op.start_tick, end: op.end_tick } };
  }

  #revisionProblem(run, revision) {
    const latest = this.#latest(run);
    if (!latest) return 'unknown_run';
    return revision < latest.revision ? 'stale_revision' : revision > latest.revision ? 'unknown_revision' : null;
  }

  // 工序報工：批次與版本、最新版有這道、工件與站點相符
  #operationProblem(event) {
    const problem = this.#revisionProblem(event.production_run_id, event.schedule_revision);
    if (problem) return problem;
    const op = this.#operation(event.production_run_id, event.schedule_revision, event.operation_id);
    if (!op) return 'unknown_operation';
    return event.piece !== op.piece ? 'wrong_piece' : event.station !== op.station ? 'wrong_station' : null;
  }

  // 進站：這道還沒進站，同一件的前一道（最新版裡排在前面的）已出站
  #trackInProblem(event) {
    if (this.#tracked('track_in', event)) return 'already_tracked_in';
    const op = this.#operation(event.production_run_id, event.schedule_revision, event.operation_id);
    const before = this.#db.prepare(`select operation_id from operations where production_run_id = ? and revision = ?
      and piece = ? and step_index < ?`).all(event.production_run_id, event.schedule_revision, op.piece, op.step_index);
    return before.every(b => this.#tracked('track_out', { ...event, operation_id: b.operation_id })) ? null : 'previous_open';
  }

  #tracked(method, { production_run_id, operation_id }) {
    return !!this.#row('select 1 from records where method = ? and production_run_id = ? and operation_id = ?',
      method, production_run_id, operation_id);
  }

  #latest(run) {
    return this.#row('select * from schedules where production_run_id = ? order by revision desc limit 1', run);
  }

  #operation(run, revision, operation_id) {
    return this.#row('select * from operations where production_run_id = ? and revision = ? and operation_id = ?',
      run, revision, operation_id);
  }

  #row(sql, ...params) { return this.#db.prepare(sql).get(...params); }

  // 注入的延遲在寫入之後才發生：寫入已提交，只是回應晚到
  async #respond(call, run, operation_id, result) {
    const op = this.#row('select piece, step from operations where production_run_id = ? and operation_id = ? limit 1',
      run, operation_id);
    const fault = op && this.#faults.get(run)?.find(f => f.call === call && f.at.piece === op.piece && f.at.step === op.step
      && f.hits < f.times);
    if (!fault) return result;
    fault.hits++;
    if (fault.delay <= this.#timeoutMs) {
      await sleep(fault.delay);
      return result;
    }
    await sleep(this.#timeoutMs);
    throw new MesError('timeout', `MES 超過 ${this.#timeoutMs} 毫秒沒有回應`);
  }
}

const transactionId = record => `MES-${String(record).padStart(6, '0')}`;
