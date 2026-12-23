// @ts-check
// 可重建資源的快取（P8-1C）：批次模擬（同步重算）與工件標記貼圖（非同步產生）。不碰 DOM 與 Three.js，持有者在 release 裡釋放。
//
// 每個鍵是三種狀態之一：等待中（build 還沒好）、使用中（pinned(key) 回 true）、閒置。
// 閒置的超過 limit 時淘汰最久沒用的那幾個並 release。等待中與使用中的不淘汰，也不算進 limit。
// 未命中就重建，所以淘汰只影響要不要重算，不影響結果。非同步 build 失敗的鍵記成 null（閒置，淘汰後下次會重試）。
// 等待中的鍵被 clear 掉之後才完成：結果不寫回，直接 release（晚到的舊結果不覆蓋新的）。

/**
 * @template V
 * @param {{ limit: number, build: (key: string, input: any) => V | Promise<V>, release?: (value: V, key: string) => void,
 *   pinned?: (key: string) => boolean }} options
 */
export function createResourceCache({ limit, build, release = () => {}, pinned = () => false }) {
  /** @type {Map<string, { pending: boolean, value: V | null, promise: Promise<V | null> | null }>} */
  const entries = new Map(); // 插入順序就是最近使用順序：每次用到就移到最後

  function touch(key, entry) { entries.delete(key); entries.set(key, entry); }
  function drop(key, entry) {
    entries.delete(key);
    if (entry.value !== null) release(entry.value, key);
  }
  function sweep() {
    const idle = [...entries].filter(([key, entry]) => !entry.pending && !pinned(key));
    for (const [key, entry] of idle.slice(0, Math.max(0, idle.length - limit))) drop(key, entry);
  }
  function start(key, input) {
    const made = build(key, input); // 同步重算丟的例外照樣丟給呼叫端，不記
    if (!(made instanceof Promise)) {
      entries.set(key, { pending: false, value: made, promise: null });
      sweep();
      return;
    }
    const entry = { pending: true, value: null, promise: null };
    entry.promise = made.then(value => value, () => null).then(value => {
      if (entries.get(key) !== entry) { if (value !== null) release(value, key); return null; } // 已經清掉：晚到的結果不寫回
      entry.pending = false;
      entry.value = value;
      sweep();
      return value;
    });
    entries.set(key, entry);
  }

  return {
    // 有就回（記成最近用過），沒有就重建：同步的馬上回值，非同步的先回 null、好了以後再 get 就有
    get(key, input) {
      const entry = entries.get(key);
      if (entry) { touch(key, entry); return entry.value; }
      start(key, input);
      return entries.get(key)?.value ?? null;
    },
    // 等到這個鍵建好（失敗是 null）
    async load(key, input) {
      if (!entries.has(key)) start(key, input);
      const entry = entries.get(key);
      touch(key, entry);
      return entry.pending ? entry.promise : entry.value;
    },
    // 使用中的狀態變了（換批、換頁、換件）：淘汰變成閒置的
    sweep,
    // 全部釋放，等待中的完成後也不寫回
    clear() { for (const [key, entry] of [...entries]) drop(key, entry); },
    stats() {
      const all = [...entries];
      const pending = all.filter(([, e]) => e.pending).length, used = all.filter(([key, e]) => !e.pending && pinned(key)).length;
      return { size: all.length, pending, pinned: used, idle: all.length - pending - used };
    },
  };
}
