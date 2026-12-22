// 履歷副本同步的人工操作（契約第 8 節）。Mac 的 tools/hermes-sync.mjs 與私有服務的 server/sync-admin.js 共用。
// 只改同步中繼資料，不推送；推送由服務裡的同步程序做。回 { ok, lines }，由呼叫端印出。
//   status                     納入的批次、本機與副本序號、封鎖原因
//   history <批號…> [confirm]  列出要納入的歷史批次與要送的內容；confirm 才寫入（要 HERMES_FACTORY_SYNC_HISTORY=true）
//   resume <批號>              核帳後解除封鎖。遠端仍比本機新（remote_ahead）時，下一次對帳會再封鎖
export function syncCommand(store, { source, destination, history }, command, ids, { confirm = false } = {}) {
  const fail = message => ({ ok: false, lines: [message] });
  if (command === 'status') {
    const runs = store.runs(destination, source);
    return { ok: true, lines: [`來源 ${source} → ${destination}，納入 ${runs.length} 批`,
      ...runs.map(r => [r.id, r.run_uid, `本機 ${r.local_seq}`, `副本 ${r.synced_seq}`, r.blocked ? `封鎖：${r.blocked}` : r.last_error ?? ''].join('  '))] };
  }
  if (command === 'history') {
    if (!ids.length) return fail('要指定批號');
    if (confirm && !history) return fail('要納入歷史批次，先設 HERMES_FACTORY_SYNC_HISTORY=true');
    const rows = store.history(source, ids, { confirm }), ok = rows.filter(r => r.ok);
    return { ok: true, lines: [
      ...rows.map(r => r.ok ? `${r.id}  ${r.run_uid}（${r.origin === 'legacy' ? '舊批次，UUID v5' : '已有 UID'}）  ${r.events} 筆  建立 ${r.created_at}` : `${r.id}  不能納入：${r.reason}`),
      `${ok.length} 批、${ok.reduce((n, r) => n + r.events, 0)} 筆事件。送出內容：表頭（訂單、配方、情境、建立時間）、各版派工與隔離、`
        + '精簡事件（契約第 2 節白名單，讀值只有文字與信心，不含圖片、框位、完整 MES 交易）',
      confirm ? `已納入來源 ${source}，同步服務下一次巡檢開始補送` : '尚未納入；確認後加 --confirm'] };
  }
  if (command === 'resume') {
    const row = ids[0] && store.runs(destination, source, ids[0]);
    if (!row) return fail('不在納入範圍的批號');
    if (!row.blocked) return fail(`${row.id} 沒有封鎖`);
    store.unblock({ destination, source, uid: row.run_uid });
    return { ok: true, lines: [`${row.id} 已解除封鎖（原因：${row.blocked}）`] };
  }
  return fail('用法：status | history <批號…> [--confirm] | resume <批號>');
}
