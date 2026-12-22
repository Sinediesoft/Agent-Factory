// 履歷副本的同步中繼資料（P5-3，契約見 tests/fixtures/hermes-sync/CONTRACT.md 第 1、8 節）。
// 跟批次帳（store.js）開同一個 SQLite 檔的另一條連線：批次、事件只讀，只寫下面四張同步表與舊批次的身分。
//   hermes_scope    每個來源首次啟用時的納入界線（runs 的 rowid），重啟不重設
//   hermes_include  指定納入的歷史批次（tools/hermes-sync.mjs history --confirm 寫入）
//   hermes_sync     游標：(目的端, 來源, UID) → 遠端確認的連續序號、遠端時間、錯誤、封鎖、下次重試
//   hermes_lease    同一本帳同一個 (目的端, 來源) 只有一個同步服務在排程
// 游標只在兩種情況變：200 回覆前移（取 max，過期回覆不會倒退），對帳確認遠端被還原才下調（lower）。
import { DatabaseSync } from 'node:sqlite';
import { legacyRunUid } from '../../src/hermes-projection.js';

const SCHEMA = `
create table if not exists run_identity (production_run_id text primary key, run_uid text not null unique, origin text not null,
  created_at text not null);
create table if not exists hermes_scope (source text primary key, after_rowid integer not null, enabled_at text not null);
create table if not exists hermes_include (source text not null, run_uid text not null, included_at text not null,
  primary key (source, run_uid));
create table if not exists hermes_sync (destination_id text not null, source text not null, run_uid text not null,
  production_run_id text not null, synced_seq integer not null default 0, remote_local_seq integer, last_progress_at text,
  last_contact_at text, last_error text, blocked text, attempts integer not null default 0, next_retry_at integer,
  updated_at text not null, primary key (destination_id, source, run_uid));
create table if not exists hermes_lease (destination_id text not null, source text not null, owner text not null,
  until integer not null, primary key (destination_id, source));
`;

// 納入的批次：界線之後新建的，或指定納入的。最大序號與末筆類型走 events 的主鍵索引，不重算狀態
const INCLUDED = `
select r.id, r.created_at, i.run_uid,
  coalesce((select max(seq) from events e where e.production_run_id = r.id), 0) as local_seq,
  (select type from events e where e.production_run_id = r.id order by seq desc limit 1) as last_type,
  coalesce(s.synced_seq, 0) as synced_seq, s.remote_local_seq, s.last_progress_at, s.last_contact_at, s.last_error,
  s.blocked, coalesce(s.attempts, 0) as attempts, s.next_retry_at, s.updated_at
from runs r join run_identity i on i.production_run_id = r.id
left join hermes_sync s on s.destination_id = :destination and s.source = :source and s.run_uid = i.run_uid
where r.rowid > coalesce((select after_rowid from hermes_scope where source = :source), 9e18)
  or i.run_uid in (select run_uid from hermes_include where source = :source)`;

export class SyncStore {
  #db; #now;

  constructor({ path, now = Date.now }) {
    if (!path || path === ':memory:') throw new Error('SyncStore 要跟批次帳開同一個檔');
    this.#db = new DatabaseSync(path);
    this.#db.exec('pragma journal_mode = wal; pragma busy_timeout = 5000;');
    this.#db.exec(SCHEMA);
    this.#now = now;
  }

  close() { this.#db.close(); }

  // 首次啟用這個來源時記下界線：之後新建的批次才納入。已有界線就照舊
  ensureScope(source) {
    this.#db.prepare(`insert into hermes_scope select ?, coalesce(max(rowid), 0), ? from runs where true
      on conflict (source) do nothing`).run(source, this.#iso());
    return this.#db.prepare('select * from hermes_scope where source = ?').get(source);
  }

  // 納入的批次與各自的游標。runId 給了只回那一批
  runs(destination, source, runId = null) {
    const sql = runId ? `${INCLUDED.replace('where r.rowid', 'where r.id = :id and (r.rowid')})` : `${INCLUDED} order by r.rowid`;
    const rows = this.#db.prepare(sql).all({ destination, source, ...(runId && { id: runId }) });
    return runId ? rows[0] ?? null : rows;
  }

  // 本機有這批但不在納入範圍時，回它的身分（看板顯示「未納入」用）
  identity(runId) {
    return this.#db.prepare('select run_uid, origin from run_identity where production_run_id = ?').get(runId) ?? null;
  }

  // 推送用：同一個讀取快照裡的批次快照、fromSeq 起的事件與本機最大序號
  slice(runId, fromSeq) {
    return this.#read(() => {
      const row = this.#db.prepare('select snapshot from runs where id = ?').get(runId);
      if (!row) return null;
      const events = this.#db.prepare('select body from events where production_run_id = ? and seq >= ? order by seq')
        .all(runId, fromSeq).map(r => JSON.parse(r.body));
      const { n } = this.#db.prepare('select coalesce(max(seq), 0) as n from events where production_run_id = ?').get(runId);
      return { run: JSON.parse(row.snapshot), events, localSeq: n };
    });
  }

  // 歷史批次：列出（confirm=false）或納入（confirm=true）。沒有身分的舊批次在這裡以 UUID v5 配一次，之後不重算。
  // 無法識別的（缺建立時間或第 1 版）不納入，回原因
  history(source, ids, { confirm = false } = {}) {
    const fn = () => ids.map(id => {
      const row = this.#db.prepare('select snapshot, created_at from runs where id = ?').get(id);
      if (!row) return { id, ok: false, reason: 'not_found' };
      let identity = this.identity(id);
      if (!identity) {
        let uid;
        try { uid = legacyRunUid(source, JSON.parse(row.snapshot)); } catch (error) { return { id, ok: false, reason: error.code ?? error.message }; }
        identity = { run_uid: uid, origin: 'legacy' };
        if (confirm) this.#db.prepare(`insert into run_identity values (?, ?, 'legacy', ?)`).run(id, uid, row.created_at);
      }
      const { n } = this.#db.prepare('select count(*) as n from events where production_run_id = ?').get(id);
      if (confirm) this.#db.prepare('insert into hermes_include values (?, ?, ?) on conflict do nothing')
        .run(source, identity.run_uid, this.#iso());
      return { id, ok: true, run_uid: identity.run_uid, origin: identity.origin, events: n, created_at: row.created_at };
    });
    return confirm ? this.#write(fn) : this.#read(fn);
  }

  // 200 回覆：游標只前移，遠端時間與已知來源進度照回覆記下，錯誤與重試歸零
  advance(key, { synced, remoteLocalSeq, lastProgressAt, lastContactAt }) {
    this.#ensure(key);
    this.#db.prepare(`update hermes_sync set synced_seq = max(synced_seq, ?), remote_local_seq = ?, last_progress_at = ?,
      last_contact_at = ?, last_error = null, attempts = 0, next_retry_at = null, updated_at = ? ${WHERE}`)
      .run(synced, remoteLocalSeq, lastProgressAt, lastContactAt, this.#iso(), ...pk(key));
  }

  // 對帳：記遠端時間與已知來源進度，不動游標
  contact(key, { remoteLocalSeq, lastProgressAt, lastContactAt }) {
    this.#ensure(key);
    this.#db.prepare(`update hermes_sync set remote_local_seq = ?, last_progress_at = ?, last_contact_at = ?, updated_at = ? ${WHERE}`)
      .run(remoteLocalSeq, lastProgressAt, lastContactAt, this.#iso(), ...pk(key));
  }

  // 對帳確認遠端被還原（遠端沒有這批或連續序號較小）才下調
  lower(key, synced) {
    this.#ensure(key);
    this.#db.prepare(`update hermes_sync set synced_seq = min(synced_seq, ?), updated_at = ? ${WHERE}`).run(synced, this.#iso(), ...pk(key));
  }

  // 暫時故障：記錯誤、第幾次、下次可重試的時間
  failed(key, error, nextRetryAt) {
    this.#ensure(key);
    this.#db.prepare(`update hermes_sync set last_error = ?, attempts = attempts + 1, next_retry_at = ?, updated_at = ? ${WHERE}`)
      .run(error, nextRetryAt, this.#iso(), ...pk(key));
  }

  // 封鎖：停送這一批並留原因。只有 unblock（tools/hermes-sync.mjs 或 server/sync-admin.js 的 resume）能解除，清游標解不開
  block(key, reason) {
    this.#ensure(key);
    this.#db.prepare(`update hermes_sync set blocked = ?, last_error = ?, next_retry_at = null, updated_at = ? ${WHERE}`)
      .run(reason, reason, this.#iso(), ...pk(key));
  }

  unblock(key) {
    this.#db.prepare(`update hermes_sync set blocked = null, last_error = null, attempts = 0, next_retry_at = null, updated_at = ?
      ${WHERE}`).run(this.#iso(), ...pk(key));
  }

  // 租約：沒人握、過期或自己握著就取得（續約）
  lease(destination, source, owner, ttlMs) {
    const now = this.#now();
    return this.#write(() => {
      const row = this.#db.prepare('select owner, until from hermes_lease where destination_id = ? and source = ?').get(destination, source);
      if (row && row.owner !== owner && row.until > now) return false;
      this.#db.prepare(`insert into hermes_lease values (?, ?, ?, ?) on conflict (destination_id, source)
        do update set owner = excluded.owner, until = excluded.until`).run(destination, source, owner, now + ttlMs);
      return true;
    });
  }

  releaseLease(destination, source, owner) {
    this.#db.prepare('delete from hermes_lease where destination_id = ? and source = ? and owner = ?').run(destination, source, owner);
  }

  #ensure(key) {
    this.#db.prepare(`insert into hermes_sync (destination_id, source, run_uid, production_run_id, updated_at) values (?, ?, ?, ?, ?)
      on conflict do nothing`).run(...pk(key), key.runId, this.#iso());
  }

  #iso() { return new Date(this.#now()).toISOString(); }

  // 讀取快照：begin 之後第一次讀取定下 WAL 快照，期間別的連線提交的事件看不到
  #read(fn) { return this.#tx('begin', fn); }
  #write(fn) { return this.#tx('begin immediate', fn); }
  #tx(begin, fn) {
    this.#db.exec(begin);
    try {
      const result = fn();
      this.#db.exec('commit');
      return result;
    } catch (error) {
      this.#db.exec('rollback');
      throw error;
    }
  }
}

const WHERE = 'where destination_id = ? and source = ? and run_uid = ?';
const pk = key => [key.destination, key.source, key.uid];
