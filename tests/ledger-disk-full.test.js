// 批次帳寫到一半出錯（P8-6 T08）：磁碟滿時 SQLite 自己回復整筆交易，批次帳要丟出原本的錯，
// 不能再下 rollback 改丟 cannot rollback；帳上不留半筆，騰出空間後照常寫。最近的寫入失敗給就緒檢查看。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MockMes } from '../services/mes/mock-mes.js';
import { ProductionLedger } from '../services/production/store.js';
import { input, ledgerDisk } from './production-harness.js';

const T0 = Date.parse('2026-12-24T01:00:00Z');
class CountingMes extends MockMes {
  published = 0;
  async publish_schedule(event) { this.published++; return super.publish_schedule(event); }
}

function open(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-full-')), path = join(dir, 'production.sqlite');
  const mes = new CountingMes(), clock = { now: T0 };
  const disk = ledgerDisk(() => new ProductionLedger({ path, mes, now: () => clock.now })), ledger = disk.value;
  const raw = new DatabaseSync(path);
  t.after(() => { raw.close(); ledger.close(); mes.close(); rmSync(dir, { recursive: true, force: true }); });
  return { ...disk, ledger, mes, raw, clock };
}
const rows = raw => ['runs', 'run_identity', 'approvals', 'events', 'transactions']
  .map(table => [table, raw.prepare(`select count(*) as n from ${table}`).get().n]);
const FULL = { code: 'ERR_SQLITE_ERROR', errcode: 13, message: 'database or disk is full' };

test('when the disk fills mid-write, SQLite rolls the write back and the ledger throws the full-disk error, then writes again once there is room', async t => {
  const { ledger, mes, raw, clock, fill, free, inTransaction } = open(t);
  const { run } = ledger.createRun(input('SO-002'));
  const before = rows(raw);
  fill();
  assert.throws(() => ledger.createRun(input('SO-001')), FULL);
  assert.equal(inTransaction(), false, 'SQLite 自己回復了整筆交易');
  clock.now += 1000;
  await assert.rejects(ledger.callMes(run.id, 'publish_schedule'), FULL);
  assert.equal(inTransaction(), false);
  assert.equal(mes.published, 0, '交易記不下來就不打 MES');
  assert.deepEqual(rows(raw), before, '帳上不留半筆');
  assert.equal(raw.prepare('pragma integrity_check').get().integrity_check, 'ok');
  const failure = { at: new Date(clock.now).toISOString(), message: 'database or disk is full' };
  assert.deepEqual(ledger.writeFailure(), failure);
  assert.equal(ledger.appendEvent('prod-missing', { type: 'production.started', event_id: 'prod-missing:a', sim_tick: 0 }).code,
    'not_found');
  assert.deepEqual(ledger.writeFailure(), failure, '沒寫東西的交易在磁碟滿時也會成功，不算恢復');

  free();
  const second = ledger.createRun(input('SO-001'));
  assert.equal(second.run.id, run.id.replace(/001$/, '002'));
  assert.equal(ledger.writeFailure(), null, '寫進去就恢復');
  assert.equal((await ledger.callMes(run.id, 'publish_schedule')).ok, true);
  assert.deepEqual(ledger.getRun(run.id).transactions.map(x => x.state), ['confirmed']);
  assert.equal(mes.published, 1);
});

test('a write failure counts for one minute; with no write since, the ledger cannot tell and stops reporting it', t => {
  const { ledger, clock, fill } = open(t);
  ledger.createRun(input('SO-002'));
  fill();
  assert.throws(() => ledger.createRun(input('SO-001')), FULL);
  clock.now += 59_999;
  assert.equal(ledger.writeFailure()?.message, 'database or disk is full');
  clock.now += 1;
  assert.equal(ledger.writeFailure(), null);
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
  assert.equal(ledger.writeFailure()?.message, 'UNIQUE constraint failed: runs.id');
  assert.equal((await ledger.callMes(run.id, 'publish_schedule')).ok, true);
  assert.equal(ledger.writeFailure(), null);
});
