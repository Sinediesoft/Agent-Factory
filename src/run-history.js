// @ts-check
// 生產列的歷史批次清單（P8-4）。整份清單要摺疊每一批，所以只在畫面要顯示歷史時讀：
// 驅動端與跟隨端接回時只讀最新一批，這裡在目前批次換了或狀態變了（建批、開始、停線、恢復、完成、終止）時另取。
// api：production-client.js 的 productionClient。同時有兩次在讀時只收最後一次的清單
export function createRunHistory({ api, onChange = () => {} }) {
  let runs = [], key = null, asked = 0;
  return {
    get runs() { return runs; },
    // batch：驅動端或跟隨端的目前批次，null 是還沒有批次
    follow(batch) {
      const next = batch ? `${batch.run.id}:${batch.state.status}` : '';
      if (next === key) return;
      key = next;
      const mine = ++asked;
      api.list().then(reply => {
        if (!reply.ok || mine !== asked) return;
        runs = reply.runs;
        onChange();
      });
    },
  };
}
