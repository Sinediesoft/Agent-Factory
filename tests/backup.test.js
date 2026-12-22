// 整卷備份、核對與還原（P7-3，server/backup.js）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MesError } from '../services/mes/contract.js';
import { MockMes } from '../services/mes/mock-mes.js';
import { ProductionLedger } from '../services/production/store.js';
import { backup, restore, verify } from '../server/backup.js';
import { recordVersion } from '../server/versions.js';
import { createProductionDriver } from '../src/production-driver.js';
import { input } from './production-harness.js';

const temp = t => { const dir = mkdtempSync(join(tmpdir(), 'backup-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
const open = dir => {
  const mes = new MockMes({ path: join(dir, 'mes.sqlite') }), ledger = new ProductionLedger({ path: join(dir, 'production.sqlite'), mes });
  return { mes, ledger, close() { ledger.close(); mes.close(); } };
};
// 一批做到一半，最後一筆進站 MES 沒回應，留一筆未決
async function volume(t) {
  const root = temp(t), data = join(root, 'data');
  mkdirSync(join(data, 'captures', 'run'), { recursive: true });
  writeFileSync(join(data, 'captures', 'run', 'a.raw.png'), 'png');
  recordVersion(data, { version: 'v1' });
  const { ledger, mes, close } = open(data);
  const api = { list: async () => ({ ok: true, runs: ledger.listRuns() }), get: async id => ({ ok: true, ...ledger.getRun(id) }),
    create: async b => ledger.createRun(b), event: async (id, b) => ledger.appendEvent(id, b), mes: (id, m, b) => ledger.callMes(id, m, b) };
  let at = 0;
  const driver = createProductionDriver({ api, now: () => at });
  const run = await driver.create(input('SO-002'));
  await driver.start();
  driver.setRate(1e6);
  const trackIn = mes.track_in.bind(mes);
  while (driver.batch.state.status === 'running' && !driver.batch.state.pending.length) {
    if (driver.batch.state.counts.trackOut >= 4) mes.track_in = async e => { await trackIn(e); throw new MesError('timeout', '沒回應'); };
    driver.advance(at += 100);
    await driver.settled();
  }
  const view = ledger.getRun(run.id);
  assert.equal(view.state.pending.length, 1);
  return { root, data, id: run.id, view, close, to: join(root, 'backups') };
}

test('refuses while the service has the volume open, then restores an equal volume where resending adds nothing', async t => {
  const v = await volume(t);
  assert.throws(() => backup({ data: v.data, to: v.to }), /還有程序在用/);
  assert.deepEqual(readdirSync(v.to), [], '失敗不留半份');
  v.close();
  const made = backup({ data: v.data, to: v.to });
  assert.deepEqual([made.batches, made.pending], [1, 1]);
  assert.throws(() => backup({ data: v.data, to: join(v.data, 'inside') }), /不能放在資料卷裡/);
  const data = join(v.root, 'new'), out = await restore({ from: made.path, data });
  assert.ok(out.resent > 10);
  assert.equal(readFileSync(join(data, 'captures/run/a.raw.png'), 'utf8'), 'png');
  assert.ok(existsSync(join(data, 'versions.json')));
  const again = open(data), view = again.ledger.getRun(v.id);
  assert.deepEqual(view, v.view, '事件、交易、未決都一樣');
  assert.equal((await again.ledger.callMes(v.id, 'track_in', { operation_id: view.state.pending[0].event_id.split(':')[1], manual: true })).result.replayed, true,
    '未決交易用原 ID 核對，MES 認得');
  again.close();
  await assert.rejects(restore({ from: made.path, data }), /不是空的/);
  assert.equal(verify({ from: made.path }).pending, 1, '還原沒有動到備份');
});

test('includes committed rows that are still only in the WAL', async t => {
  const v = await volume(t), crashed = join(v.root, 'crashed'); // 服務沒關就複製＝斷電後的資料卷
  mkdirSync(crashed);
  for (const f of readdirSync(v.data).filter(f => /sqlite/.test(f))) copyFileSync(join(v.data, f), join(crashed, f));
  v.close();
  assert.ok(existsSync(join(crashed, 'production.sqlite-wal')));
  const made = backup({ data: crashed, to: v.to }), out = await restore({ from: made.path, data: join(v.root, 'from-wal') });
  assert.deepEqual([out.batches, out.events, out.pending], [1, v.view.events.length, 1]);
});

test('a damaged, incomplete or padded backup is refused before anything is written', async t => {
  const v = await volume(t);
  v.close();
  const damage = { 'captures/run/a.raw.png': '雜湊不符', 'production.sqlite': '雜湊不符', 'extra.txt': '清單以外' };
  let n = 0;
  for (const [path, reason] of Object.entries(damage)) {
    const made = backup({ data: v.data, to: v.to, now: () => Date.UTC(2026, 0, 1) + n++ });
    appendFileSync(join(made.path, path), 'x');
    const data = join(v.root, `bad-${n}`);
    await assert.rejects(restore({ from: made.path, data }), new RegExp(reason));
    assert.equal(existsSync(data), false);
  }
  await assert.rejects(restore({ from: v.data, data: join(v.root, 'x') }), /manifest/);
});

test('keeps the latest seven daily backups, every upgrade snapshot and files it did not make', async t => {
  const v = await volume(t);
  v.close();
  mkdirSync(join(v.to, 'daily-mine'), { recursive: true });
  const at = i => () => Date.UTC(2026, 11, 1 + i);
  const upgrade = backup({ data: v.data, to: v.to, upgrade: true, now: at(0) });
  const daily = Array.from({ length: 9 }, (_, i) => backup({ data: v.data, to: v.to, now: at(i) }));
  assert.equal(daily.at(-1).removed.length, 1);
  assert.deepEqual(readdirSync(v.to).sort(), ['daily-mine', ...daily.slice(2).map(d => d.path.split('/').at(-1)), upgrade.path.split('/').at(-1)].sort());
});

test('the command line reports what is wrong and exits non-zero', t => {
  const run = (...args) => spawnSync(process.execPath, [join(import.meta.dirname, '../server/backup.js'), ...args], { encoding: 'utf8' });
  assert.match(run('backup').stderr, /用法/);
  const out = run('backup', '--data', temp(t), '--to', temp(t));
  assert.equal(out.status, 1);
  assert.match(out.stderr, /不是資料卷/);
});

test('the version list grows only when the version changes', t => {
  const dir = temp(t);
  recordVersion(dir, { version: 'a' }); recordVersion(dir, { version: 'a' });
  assert.deepEqual(recordVersion(dir, { version: 'b' }).map(e => e.factory), ['a', 'b']);
});
