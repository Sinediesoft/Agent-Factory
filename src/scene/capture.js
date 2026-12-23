// @ts-check
// 辨識截圖（P4-3，P8-2B 抽出）：3D 設到關卡那個 tick、那件貼上這一次的標記，用場景的辨識相機拍。操作頁與取像頁共用。
// 拍的是實際的場景，不是使用者正在看的畫面：機內監視會藏別台機台與工件、剖開機殼，機外監視藏別區，上下料試播藏別台。
// 所以拍的當下切回一般場景；拍完不論成功或擲錯都在 finally 還原使用者的畫面與那件的外觀，還原之後才編 PNG。
import { textureFor } from '../scenario-readings.js';
import { markOf } from '../workpiece-marking.js';
import { PLAIN_VIEW } from './scene-data.js';

/**
 * @param {{ scene: ReturnType<typeof import('./factory-scene.js').createFactoryScene>, ready: Promise<unknown>,
 *   showing: () => ({ run: { id: string } } | null), stateAt: (tick?: number) => any, restore: () => void }} deps
 * ready：模型裝好（含 CNC 外殼的結果）才綁相機。showing()：3D 正在播的批次快照，沒有是 null（工件標記也看它）。
 * stateAt(tick)：那個 tick 的場景狀態，省略是現在。restore()：把場景還原成使用者正在看的畫面
 */
export function createSceneCapture({ scene, ready, showing, stateAt, restore }) {
  function plain(state, shoot) {
    try {
      scene.cutaway(PLAIN_VIEW, state);
      scene.update(state, { view: PLAIN_VIEW, batch: showing() });
      return shoot();
    } finally { restore(); }
  }
  return {
    // 依新布局重綁辨識相機並每台試拍（vision-capture.js 的 bind），回 { ok, error?, ms, shots }
    async bind(stations) {
      await ready;
      return plain(stateAt(), () => scene.rig.bind(stations));
    },
    // 一次辨識截圖，回 { png: Blob, timing }。標記貼圖先等好（等的期間不淘汰），3D 不是在播這一批就不拍
    /** @returns {Promise<import('../contracts/capture.js').BlobShot>} */
    async shoot({ run, operation, attempt, tick, replaced }) {
      const look = textureFor(run.scenario, operation, { attempt, replaced }), mark = markOf({ recipeCode: run.recipeCode, date: run.date, ...look });
      let shot;
      try {
        const texture = await scene.marks.hold(mark);
        if (!texture) throw new Error('工件標記貼圖產生失敗');
        if (showing()?.run.id !== run.id) throw new Error(`3D 沒有在播批次 ${run.id}`);
        shot = plain(stateAt(tick), () => {
          const mesh = scene.workpiece(operation.piece), top = mesh.material[2], before = { visible: mesh.visible, map: top.map };
          // 還沒貼過圖的頂面換上貼圖要重編著色器（needsUpdate），還原時也一樣
          mesh.visible = true; top.map = texture; top.needsUpdate = !before.map;
          try { return scene.rig.shoot(operation.station); }
          finally { mesh.visible = before.visible; top.map = before.map; top.needsUpdate = !before.map; }
        });
      } finally { scene.marks.release(mark); }
      return scene.rig.encode(shot);
    },
  };
}
