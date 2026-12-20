// 履歷副本同步的人工操作（P5-3，契約第 8 節）。設定從 .env.local 與環境變數讀 HERMES_FACTORY_*，帳在 .local/production/。
//   node tools/hermes-sync.mjs status                    納入的批次、本機與副本序號、封鎖原因
//   node tools/hermes-sync.mjs history <批號…>            列出要納入的歷史批次與要送的內容，不寫入
//   node tools/hermes-sync.mjs history <批號…> --confirm  納入（要 HERMES_FACTORY_SYNC_HISTORY=true）
//   node tools/hermes-sync.mjs resume <批號>              修正原因後解除封鎖，同步服務下一次巡檢續送
//   --ledger=<路徑>  改用別的批次帳（例如備份或驗收用的副本）
// 這裡只改同步中繼資料，不推送；推送由 dev server 裡的同步服務做。/production/sync 不能開歷史或解封鎖。
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnv } from 'vite';
import { SyncStore } from '../services/production/sync-store.js';
import { syncConfig } from '../src/hermes-sync.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const [command, ...rest] = process.argv.slice(2);
const LEDGER = rest.find(a => a.startsWith('--ledger='))?.slice(9) ?? join(ROOT, '.local/production/production.sqlite');
const confirm = rest.includes('--confirm'), ids = rest.filter(a => !a.startsWith('--'));

const env = { ...process.env, ...loadEnv('development', ROOT, 'HERMES_FACTORY_') };
// 目的端與來源照設定算，即使同步目前關著也能看、能改
const config = syncConfig({ ...env, HERMES_FACTORY_SYNC_ENABLED: 'true' });
const fail = message => { console.error(message); process.exit(1); };
if (!existsSync(LEDGER)) fail(`沒有批次帳：${LEDGER}`);
if (!config.ok) fail(config.problem);
const store = new SyncStore({ path: LEDGER });
const { source, destination } = config;

try {
  if (command === 'status') {
    const runs = store.runs(destination, source);
    console.log(`來源 ${source} → ${destination}，納入 ${runs.length} 批`);
    for (const r of runs) console.log([r.id, r.run_uid, `本機 ${r.local_seq}`, `副本 ${r.synced_seq}`, r.blocked ? `封鎖：${r.blocked}` : r.last_error ?? ''].join('  '));
  } else if (command === 'history') {
    if (!ids.length) fail('要指定批號');
    if (confirm && !config.history) fail('要納入歷史批次，先設 HERMES_FACTORY_SYNC_HISTORY=true');
    const rows = store.history(source, ids, { confirm });
    for (const r of rows) console.log(r.ok ? `${r.id}  ${r.run_uid}（${r.origin === 'legacy' ? '舊批次，UUID v5' : '已有 UID'}）  ${r.events} 筆  建立 ${r.created_at}` : `${r.id}  不能納入：${r.reason}`);
    const ok = rows.filter(r => r.ok);
    console.log(`${ok.length} 批、${ok.reduce((n, r) => n + r.events, 0)} 筆事件。送出內容：表頭（訂單、配方、情境、建立時間）、各版派工與隔離、`
      + '精簡事件（契約第 2 節白名單，讀值只有文字與信心，不含圖片、框位、完整 MES 交易）');
    console.log(confirm ? `已納入來源 ${source}，同步服務下一次巡檢開始補送` : '尚未納入；確認後加 --confirm');
  } else if (command === 'resume') {
    const row = ids[0] && store.runs(destination, source, ids[0]);
    if (!row) fail('不在納入範圍的批號');
    if (!row.blocked) fail(`${row.id} 沒有封鎖`);
    store.unblock({ destination, source, uid: row.run_uid });
    console.log(`${row.id} 已解除封鎖（原因：${row.blocked}）`);
  } else {
    fail('用法：status | history <批號…> [--confirm] | resume <批號>');
  }
} finally {
  store.close();
}
