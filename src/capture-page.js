// @ts-check
// 取像頁（P7-2，計畫 D5；P8-3 起自己組裝）：無畫面瀏覽器開 /?capture，由伺服器經 CDP 呼叫（server/capture.js）。
// 只有共用 3D 場景（src/scene/）與伺服器送來的批次快照：不掛控制台、Hermes、控制權與業務輪詢，不讀寫草稿，不跑主畫面迴圈，
// 不呼叫任何 API，不推進也不報工。入口（main.js）把下面三項掛成 window.factoryCapture：
//   ready                                   3D 模型全部載完；少一個就失敗，不拿備援外形去辨識
//   open(view)                              換批次：套那一批的布局、綁辨識相機並試拍。view 是批次帳的 getRun
//   shoot({ view, operationId, attempt, tick })  回 { png: base64, timing }，照 view 的版次與換件狀態拍
import { restorePlan, runLayout } from './plan-state.js';
import { stateAt } from './playback.js';
import { gateStatuses } from './production-driver.js';
import { FINAL } from './production-run.js';
import { createSceneCapture } from './scene/capture.js';
import { createFactoryScene } from './scene/factory-scene.js';
import { PLAIN_VIEW, createBatchRuns, indexRun, sceneSource } from './scene/scene-data.js';

/** @param {Blob} blob @returns {Promise<import('./contracts/capture.js').Base64Png>} */
const base64 = blob => new Promise((resolve, reject) => {
  const reader = new FileReader();
  // readAsDataURL 的結果是 data:image/png;base64,… 字串，去掉前綴就是 Base64Png
  reader.onload = () => { const url = /** @type {string} */ (reader.result); resolve(/** @type {any} */ (url.slice(url.indexOf(',') + 1))); };
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(blob);
});

/** @returns {import('./contracts/capture.js').CapturePage} */
export function mountCapturePage() {
  let current = null; // 伺服器最後送來的批次快照
  // 批次某一版的時刻表不留快取：只留這一批生效的版與初版（辨識相機綁初版的布局）
  const batchRun = createBatchRuns({ limit: 0, inUse: () => current ? [[current.run.id, current.state.revision], [current.run.id, 1]] : [] });
  // 還沒播批次時是出廠的正式布局（模型要裝在布局上才載得完）；地板一律出廠大小
  const { applied } = restorePlan(null), floor = applied.resources.floor;
  const factory = { id: null, layout: applied.layout, ...runLayout(applied.layout, applied.orderId, applied.resources) };
  let shown = factory; // 3D 正在播的：批次代號（null 是出廠布局）、布局與那一版的 config、run

  const canvas = document.createElement('canvas');
  document.body.replaceChildren(canvas);
  const scene = createFactoryScene({ canvas, scale: 1.1, shown: { config: factory.config, layout: factory.layout, floor, index: indexRun(factory.run) } });
  const ready = scene.load(() => {}).then(shellError => { if (shellError) throw shellError; })
    .catch(error => { console.error('3D 模型載入失敗', error); throw new Error('3D 模型載入失敗'); });
  // 現在的場景：播批次時是快照的 tick 與關卡狀態，出廠布局是 0
  const showing = () => shown.id && current;
  const sceneState = (tick = shown.id ? current.state.tick : 0) => stateAt(shown.run, tick, shown.id ? gateStatuses(current.run, current.state, tick) : null);
  const plain = () => { const state = sceneState(); scene.cutaway(PLAIN_VIEW, state); scene.update(state, { view: PLAIN_VIEW, batch: showing() }); };
  const sceneCapture = createSceneCapture({ scene, ready, showing, stateAt: sceneState, restore: plain });

  // 播哪一批跟操作頁同一條規則（sceneSource）：生產、停線與完成的批次播那一批，就緒的還是出廠布局。換了才重裝
  function show() {
    const id = sceneSource(current, { dirty: false, editing: false });
    const next = id ? { id, layout: current.run.layout, ...batchRun(current.run, current.state.revision) } : factory;
    if (next.id === shown.id && next.run === shown.run) return;
    shown = next;
    const state = sceneState();
    scene.show({ config: shown.config, layout: shown.layout, floor, index: indexRun(shown.run) });
    scene.update(state, { view: PLAIN_VIEW, batch: showing() });
  }
  async function open(view) {
    await ready; // 模型沒裝好就換布局，模組會沒有外形
    current = view;
    show();
    if (FINAL.has(view.state.status)) throw new Error('辨識相機沒有就緒：批次已結束');
    const bound = await sceneCapture.bind(batchRun(view.run, 1).config.stations).catch(error => ({ ok: false, error: error.message }));
    if (!bound.ok) throw new Error(`辨識相機沒有就緒：${bound.error}`);
  }
  return { ready: ready.then(() => true), open, async shoot({ view, operationId, attempt, tick }) {
    if (current?.run.id !== view.run.id) await open(view);
    current = view;
    show();
    const { run, state } = view;
    const operation = run.revisions.find(r => r.revision === state.revision).operations.find(o => o.id === operationId);
    if (!operation) throw new Error(`批次沒有工序 ${operationId}`);
    const { png, timing } = await sceneCapture.shoot({ run, operation, attempt, tick, replaced: state.operations[operationId].replaced });
    return { png: await base64(png), timing };
  } };
}
