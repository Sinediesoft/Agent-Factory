// 截圖保存（計畫 D5）：每次辨識的原圖、劣化後的圖與讀值存 {dir}/{批次}/，檔名用辨識事件 ID，不自動刪。
// 讀值檔最後寫，有讀值檔才算存好；同一個 ID 再送回原讀值，不重新解碼。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function createCaptureStore(dir) {
  const path = (run, id, suffix) => join(dir, encodeURIComponent(run), `${encodeURIComponent(id)}${suffix}`);
  const read = file => existsSync(file) ? readFileSync(file) : null;
  return {
    get(run, id) {
      const json = read(path(run, id, '.json'));
      return json && JSON.parse(json);
    },
    // raw、degraded 是 PNG Buffer；沒套劣化時 degraded 是 null
    save(run, id, { raw, degraded, reading }) {
      mkdirSync(join(dir, encodeURIComponent(run)), { recursive: true });
      writeFileSync(path(run, id, '.raw.png'), raw);
      if (degraded) writeFileSync(path(run, id, '.png'), degraded);
      writeFileSync(path(run, id, '.json'), JSON.stringify(reading));
    },
    // 送去辨識的那張（有劣化就是劣化後的）；raw 拿原圖
    png(run, id, { raw = false } = {}) {
      return (!raw && read(path(run, id, '.png'))) || read(path(run, id, '.raw.png'));
    },
  };
}
