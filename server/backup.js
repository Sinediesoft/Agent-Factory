// 資料卷的備份、核對與還原（P7-3）。整卷一起備份：兩個 SQLite（含 WAL）、截圖、讀值與版本清單。
//   node server/backup.js backup  --data <資料卷> --to <備份資料夾> [--upgrade]   先停服務；一般留最近七份，--upgrade 的不刪
//   node server/backup.js verify  --from <備份>                                  檔案雜湊、兩庫 integrity_check、逐批比對
//   node server/backup.js restore --from <備份> --data <新的空資料夾>              核對後還原，再重送全部原事件，新增必須是 0 筆
// 服務還開著就拒絕備份，複製期間也鎖著兩個庫，服務起不來。還原只寫新資料夾，不覆蓋任何資料卷；未決的 MES 交易原樣保留。
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { MockMes } from '../services/mes/mock-mes.js';
import { ProductionLedger } from '../services/production/store.js';

const DATABASES = ['production.sqlite', 'mes.sqlite'], MANIFEST = 'manifest.json';
export const KEEP = 7;
const NAME = /^(daily|upgrade)-\d{8}T\d{9}Z$/;
const sha = data => createHash('sha256').update(data).digest('hex');
const rowsHash = rows => sha(JSON.stringify(rows));

function filesIn(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter(f => f.isFile() && !f.name.endsWith('-shm'))
    .map(f => relative(dir, join(f.parentPath, f.name))).sort();
}

// 逐批的 UID、事件、交易與未決數，加上 MES 實績與其他資料表（同步游標、核准、工單、控制權）。db：{ 檔名: DatabaseSync }
function summarize(db) {
  const ledger = db['production.sqlite'], all = (from, sql, ...args) => from.prepare(sql).all(...args);
  const runs = all(ledger, 'select id, snapshot from runs order by id').map(({ id, snapshot }) => {
    const events = all(ledger, 'select seq, event_id, body from events where production_run_id = ? order by seq', id);
    const transactions = all(ledger, 'select * from transactions where production_run_id = ? order by event_id', id);
    return { id, uid: all(ledger, 'select run_uid from run_identity where production_run_id = ?', id)[0]?.run_uid ?? null,
      seq: events.at(-1)?.seq ?? 0, events: events.length, transactions: transactions.length,
      pending: transactions.filter(t => t.state !== 'confirmed').length, digest: rowsHash([snapshot, events, transactions]) };
  });
  const tables = {};
  for (const [file, from] of Object.entries(db)) for (const { name } of all(from, `select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name`)) {
    const rows = all(from, `select * from "${name}"`).map(r => JSON.stringify(r)).sort();
    tables[`${file}:${name}`] = { rows: rows.length, digest: rowsHash(rows) };
  }
  const integrity = Object.fromEntries(Object.entries(db).map(([file, from]) => [file, from.prepare('pragma integrity_check').get().integrity_check]));
  return { runs, tables, integrity };
}

const opened = (dir, use) => {
  const db = {};
  try {
    for (const file of DATABASES) db[file] = new DatabaseSync(join(dir, file));
    return use(db);
  } finally { for (const d of Object.values(db)) d.close(); }
};
// 兩個庫都鎖住再做事。別的程序開著（服務沒停）就拿不到
const locked = (dir, use) => opened(dir, db => {
  for (const [file, d] of Object.entries(db)) {
    try { d.exec('pragma busy_timeout = 0; pragma locking_mode = exclusive; begin immediate;'); }
    catch { throw new Error(`${file} 還有程序在用，先停服務再備份`); }
  }
  return use(db);
});
function requireVolume(dir) {
  for (const file of DATABASES) if (!existsSync(join(dir, file))) throw new Error(`${dir} 沒有 ${file}，不是資料卷`);
}
function requireSound({ integrity }) {
  for (const [file, state] of Object.entries(integrity)) if (state !== 'ok') throw new Error(`${file} integrity_check：${state}`);
}
function differences(expected, actual) {
  const out = [], byId = new Map(actual.runs.map(r => [r.id, r]));
  for (const run of expected.runs) if (JSON.stringify(run) !== JSON.stringify(byId.get(run.id))) out.push(`批次 ${run.id}`);
  if (expected.runs.length !== actual.runs.length) out.push(`批次數 ${expected.runs.length} → ${actual.runs.length}`);
  for (const name of new Set([...Object.keys(expected.tables), ...Object.keys(actual.tables)]))
    if (expected.tables[name]?.digest !== actual.tables[name]?.digest) out.push(`資料表 ${name}`);
  return out;
}

// 照清單複製並核對雜湊
function copyListed(from, to, files) {
  for (const { path, sha256 } of files) {
    const target = join(to, path);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(from, path), target);
    if (sha(readFileSync(target)) !== sha256) throw new Error(`${path} 的雜湊不符`);
  }
}

export function backup({ data, to, upgrade = false, keep = KEEP, now = Date.now }) {
  const volume = resolve(data), root = resolve(to);
  requireVolume(volume);
  if (root === volume || root.startsWith(volume + sep)) throw new Error('備份資料夾不能放在資料卷裡');
  const name = `${upgrade ? 'upgrade' : 'daily'}-${new Date(now()).toISOString().replace(/[-:.]/g, '')}`, final = join(root, name);
  if (existsSync(final)) throw new Error(`${final} 已經存在`);
  mkdirSync(root, { recursive: true });
  const partial = mkdtempSync(join(root, '.partial-'));
  try {
    locked(volume, db => {
      const summary = summarize(db);
      requireSound(summary);
      const files = filesIn(volume).map(path => {
        const bytes = readFileSync(join(volume, path));
        return { path, bytes: bytes.length, sha256: sha(bytes) };
      });
      copyListed(volume, partial, files);
      writeFileSync(join(partial, MANIFEST), JSON.stringify({ format: 1, name, created_at: new Date(now()).toISOString(), node: process.version, files, summary }, null, 1));
    });
    verify({ from: partial });
    renameSync(partial, final);
  } catch (error) {
    rmSync(partial, { recursive: true, force: true });
    throw error;
  }
  // 只刪自己產生的一般備份：名字相符而且有清單
  const daily = readdirSync(root).filter(n => NAME.test(n) && n.startsWith('daily-') && existsSync(join(root, n, MANIFEST))).sort();
  const removed = daily.slice(0, Math.max(0, daily.length - keep));
  for (const n of removed) rmSync(join(root, n), { recursive: true });
  return { path: final, removed, ...describe(readManifest(final)) };
}

const readManifest = from => {
  const file = join(from, MANIFEST);
  if (!existsSync(file)) throw new Error(`${from} 沒有 ${MANIFEST}，不是完整的備份`);
  return JSON.parse(readFileSync(file, 'utf8'));
};
const describe = ({ files, summary }) => ({ files: files.length, batches: summary.runs.length, events: summary.runs.reduce((a, r) => a + r.events, 0),
  transactions: summary.runs.reduce((a, r) => a + r.transactions, 0), pending: summary.runs.reduce((a, r) => a + r.pending, 0) });

// 備份本身不能被改到（開庫會把 WAL 併進去），所以兩個庫複製到暫存資料夾再開
export function verify({ from }) {
  const manifest = readManifest(from), listed = new Set(manifest.files.map(f => f.path));
  const extra = filesIn(from).filter(p => p !== MANIFEST && !listed.has(p));
  if (extra.length) throw new Error(`備份裡有清單以外的檔案：${extra.slice(0, 3).join('、')}`);
  for (const { path, sha256 } of manifest.files)
    if (!existsSync(join(from, path)) || sha(readFileSync(join(from, path))) !== sha256) throw new Error(`${path} 缺少或雜湊不符`);
  const scratch = mkdtempSync(join(tmpdir(), 'factory-verify-'));
  try {
    copyListed(from, scratch, manifest.files.filter(f => DATABASES.some(d => f.path === d || f.path === `${d}-wal`)));
    compare(manifest, scratch);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
  return describe(manifest);
}
function compare(manifest, dir) {
  const summary = opened(dir, summarize);
  requireSound(summary);
  const changed = differences(manifest.summary, summary);
  if (changed.length) throw new Error(`內容和備份清單不同：${changed.join('、')}`);
}

export async function restore({ from, data }) {
  const target = resolve(data);
  if (existsSync(target) && readdirSync(target).length) throw new Error(`${target} 不是空的，還原只寫新資料夾`);
  verify({ from });
  const manifest = readManifest(from);
  mkdirSync(target, { recursive: true });
  copyListed(from, target, manifest.files);
  compare(manifest, target);
  const resent = await resend(target);
  compare(manifest, target); // 重送後逐批、逐表還是一樣
  return { path: target, resent, added: 0, ...describe(manifest) };
}

// 把帳上的本機事件與 MES 已確認的交易用原 ID 全部重送一次。未決的不送，留給人核對
async function resend(dir) {
  const rows = opened(dir, db => ({
    events: db['production.sqlite'].prepare('select production_run_id as run, body from events order by production_run_id, seq').all(),
    transactions: db['production.sqlite'].prepare(`select method, request from transactions where state = 'confirmed'`).all() }));
  const mes = new MockMes({ path: join(dir, 'mes.sqlite') }), ledger = new ProductionLedger({ path: join(dir, 'production.sqlite'), mes });
  let sent = 0;
  try {
    for (const { run, body } of rows.events) {
      const event = JSON.parse(body);
      if (event.type.startsWith('mes.') || event.type === 'schedule.published') continue;
      if (!ledger.appendEvent(run, event).replayed) throw new Error(`重送 ${event.event_id} 被當成新事件`);
      sent++;
    }
    for (const { method, request } of rows.transactions) {
      const event = JSON.parse(request), reply = await mes[method]({ ...event, occurred_at: new Date().toISOString() });
      if (!reply.replayed) throw new Error(`重送 ${event.event_id} 時 MES 沒有認出原交易`);
      sent++;
    }
  } finally { ledger.close(); mes.close(); }
  return sent;
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  try {
    const { values, positionals: [action] } = parseArgs({ allowPositionals: true, options: { data: { type: 'string' }, to: { type: 'string' },
      from: { type: 'string' }, upgrade: { type: 'boolean' } } });
    const needs = { backup: ['data', 'to'], verify: ['from'], restore: ['from', 'data'] }[action];
    if (!needs || needs.some(n => !values[n])) throw new Error(`用法：node server/${basename(import.meta.filename)} backup --data --to [--upgrade]｜verify --from｜restore --from --data`);
    console.log(JSON.stringify(await { backup, verify, restore }[action](values)));
  } catch (error) {
    console.error(`[backup] ${error.message}`);
    process.exit(1);
  }
}
