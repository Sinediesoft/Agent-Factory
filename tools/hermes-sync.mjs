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
import { syncCommand } from '../services/production/sync-admin.js';
import { syncConfig } from '../src/hermes-sync.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const [command, ...rest] = process.argv.slice(2);
const LEDGER = rest.find(a => a.startsWith('--ledger='))?.slice(9) ?? join(ROOT, '.local/production/production.sqlite');
const confirm = rest.includes('--confirm'), ids = rest.filter(a => !a.startsWith('--'));

// 回 { ok, lines }；結束碼用 exitCode，不用 process.exit：輸出接到管線時才不會被截掉
function main() {
  const env = { ...process.env, ...loadEnv('development', ROOT, 'HERMES_FACTORY_') };
  // 目的端與來源照設定算，即使同步目前關著也能看、能改
  const config = syncConfig({ ...env, HERMES_FACTORY_SYNC_ENABLED: 'true' });
  if (!existsSync(LEDGER)) return { ok: false, lines: [`沒有批次帳：${LEDGER}`] };
  if (!config.ok) return { ok: false, lines: [config.problem] };
  const store = new SyncStore({ path: LEDGER });
  try {
    return syncCommand(store, config, command, ids, { confirm });
  } finally {
    store.close();
  }
}

const result = main();
for (const line of result.lines) (result.ok ? console.log : console.error)(line);
process.exitCode = result.ok ? 0 : 1;
