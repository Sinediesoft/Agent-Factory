// 私有服務的履歷同步人工操作（P7-5）。在 factory 容器裡跑，帳在 FACTORY_DATA，來源與目的端照服務的設定算：
//   docker compose … exec factory node server/sync-admin.js status
//   docker compose … exec factory node server/sync-admin.js resume <批號>   核帳後解除封鎖
// 私有服務只納入啟用同步後新建的批次（契約第 8 節），這裡不提供歷史納入。
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { syncCommand } from '../services/production/sync-admin.js';
import { SyncStore } from '../services/production/sync-store.js';
import { destinationId } from '../src/hermes-sync.js';

// 回 { ok, lines }；結束碼用 exitCode，不用 process.exit：輸出接到管線時才不會被截掉
function main() {
  const [command, ...ids] = process.argv.slice(2);
  const fail = message => ({ ok: false, lines: [message] });
  const { FACTORY_DATA: data, HERMES_FACTORY_URL: url, HERMES_FACTORY_SOURCE: source } = process.env;
  if (!['status', 'resume'].includes(command)) return fail('用法：status | resume <批號>（私有服務不納入歷史批次）');
  if (!data || !existsSync(join(data, 'production.sqlite'))) return fail(`沒有批次帳：${data ?? '未設定 FACTORY_DATA'}`);
  if (!url || !source) return fail('要有 HERMES_FACTORY_URL 與 HERMES_FACTORY_SOURCE');
  let destination;
  try { destination = destinationId(url); } catch { return fail('HERMES_FACTORY_URL 不是有效的網址'); }
  const store = new SyncStore({ path: join(data, 'production.sqlite') });
  try {
    return syncCommand(store, { source, destination, history: false }, command, ids);
  } finally {
    store.close();
  }
}

const result = main();
for (const line of result.lines) (result.ok ? console.log : console.error)(line);
process.exitCode = result.ok ? 0 : 1;
