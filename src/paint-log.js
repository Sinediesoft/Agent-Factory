// 更新延遲（主企劃 11.5.2，P7-4）：收到批次帳的新狀態，到看得見的那一頁畫完。樣本依批次分開。
// 呼叫的人先讓下一幀更新目前頁面，再呼叫 track；這裡排在那一幀後面，辨識截圖還在載入就等它載完。
// 分頁在背景時瀏覽器不畫，經過背景的那幾次不算延遲。
// 畫完的版本寫在 body 的 data-painted（批次:事件序號），驗收時拿它對畫面與事件。
const loadingPictures = () => Promise.all([...document.querySelectorAll('.vision-pip-frame[data-loading] img')]
  .filter(img => img.getClientRects().length).map(img => img.decode().catch(() => {})));

export function createPaintLog({ doc = document, frame = requestAnimationFrame, now = () => performance.now(), pictures = loadingPictures } = {}) {
  const samples = new Map();
  let latest = 0, switchedAt = -Infinity;
  doc.addEventListener('visibilitychange', () => { switchedAt = now(); });
  // received：收到新狀態的時刻；sample：這次算不算一筆（開頁接回、換批不算）。done() 在記完之後呼叫
  function track({ run, state }, { received, sample, done = () => {} }) {
    const visible = !doc.hidden, turn = ++latest;
    frame(async () => {
      await pictures();
      if (sample && visible && switchedAt < received) samples.set(run.id, [...samples.get(run.id) ?? [], now() - received]);
      if (turn === latest) doc.body.dataset.painted = `${run.id}:${state.seq}`;
      done();
    });
  }
  return { samples, track };
}
