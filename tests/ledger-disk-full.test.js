// 批次帳寫到一半出錯（P8-6 T08）：磁碟滿時 SQLite 自己回復整筆交易，批次帳要丟出原本的錯，
// 不能再下 rollback 改丟 cannot rollback；帳上不留半筆，騰出空間後照常寫。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MockMes } from '../services/mes/mock-mes.js';
import { ProductionLedger } from '../services/production/store.js';
import { input } from './production-harness.js';

class CountingMes extends MockMes {
  published = 0;
  async publish_schedule(event) { this.published++; return super.publish_schedule(event); }
}

// 頁數上限只對設定它的那條連線有效，所以建帳時從 exec 接過批次帳自己的連線
function open(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-full-')), path = join(dir, 'production.sqlite'), mes = new CountingMes();
  const exec = DatabaseSync.prototype.exec;
  let db, ledger;
  DatabaseSync.prototype.exec = function (sql) { db ??= this; return exec.call(this, sql); };
  try { ledger = new ProductionLedger({ path, mes }); } finally { DatabaseSync.prototype.exec = exec; }
  const raw = new DatabaseSync(path);
  t.after(() => { raw.close(); ledger.close(); mes.close(); rmSync(dir, { recursive: true, force: true }); });
  const { max_page_count: max } = db.prepare('pragma max_page_count').get();
  return { ledger, mes, raw,
    fill: () => db.exec(`pragma max_page_count = ${db.prepare('pragma page_count').get().page_count}`), // 檔案不能再長大
    free: () => db.exec(`pragma max_page_count = ${max}`),
    inTransaction: () => db.isTransaction };
}
const rows = raw => ['runs', 'run_identity', 'approvals', 'events', 'transactions']
  .map(table => [table, raw.prepare(`select count(*) as n from ${table}`).get().n]);
const FULL = { code: 'ERR_SQLITE_ERROR', errcode: 13, message: 'database or disk is full' };

test('when the disk fills mid-write, SQLite rolls the write back and the ledger throws the full-disk error, then writes again once there is room', async t => {
  const { ledger, mes, raw, fill, free, inTransaction } = open(t);
  const { run } = ledger.createRun(input('SO-002'));
  const before = rows(raw);
  fill();
  assert.throws(() => ledger.createRun(input('SO-001')), FULL);
  assert.equal(inTransaction(), false, 'SQLite 自己回復了整筆交易');
  await assert.rejects(ledger.callMes(run.id, 'publish_schedule'), FULL);
  assert.equal(inTransaction(), false);
  assert.equal(mes.published, 0, '交易記不下來就不打 MES');
  assert.deepEqual(rows(raw), before, '帳上不留半筆');
  assert.equal(raw.prepare('pragma integrity_check').get().integrity_check, 'ok');

  free();
  const second = ledger.createRun(input('SO-001'));
  assert.equal(second.run.id, run.id.replace(/001$/, '002'));
  assert.equal((await ledger.callMes(run.id, 'publish_schedule')).ok, true);
  assert.deepEqual(ledger.getRun(run.id).transactions.map(x => x.state), ['confirmed']);
  assert.equal(mes.published, 1);
});

test('a write whose transaction SQLite leaves open is rolled back, so the next write still goes through', async t => {
  const { ledger, raw, inTransaction } = open(t);
  const { run } = ledger.createRun(input('SO-002'));
  // 另一天的列占走今天下一批的代號：插入撞主鍵時 SQLite 只回復那一句，交易還開著
  const taken = run.id.replace(/001$/, '002');
  raw.prepare(`insert into runs select ?, '19700101', created_at, snapshot from runs where id = ?`).run(taken, run.id);
  const before = rows(raw);
  assert.throws(() => ledger.createRun(input('SO-001')), { message: 'UNIQUE constraint failed: runs.id' });
  assert.equal(inTransaction(), false);
  assert.deepEqual(rows(raw), before);
  assert.equal((await ledger.callMes(run.id, 'publish_schedule')).ok, true);
});
