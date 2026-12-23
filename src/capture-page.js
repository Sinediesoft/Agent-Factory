// 取像頁（P7-2，計畫 D5）：無畫面瀏覽器開 /?capture，由伺服器經 CDP 呼叫（server/capture.js）。
// 跟操作畫面同一套 3D 與辨識相機，差別是不畫主畫面、不呼叫任何 API：批次內容由伺服器送進來，只拍照，不推進也不報工。
//   window.factoryCapture.ready             3D 模型全部載完；少一個就失敗，不拿備援外形去辨識
//   window.factoryCapture.open(view)        換批次：套那一批的布局、綁辨識相機並試拍
//   window.factoryCapture.shoot({ view, operationId, attempt, tick })  回 { png: base64, timing }
import { SERVICES } from './run-mode.js';

export const CAPTURE_PAGE = SERVICES && new URLSearchParams(location.search).has('capture');

// 給驅動端的唯讀來源，取代 productionClient：讀到的就是伺服器剛送來的那一批
let current = null;
const refuse = async () => ({ ok: false, code: 'read_only', message: '取像頁不寫入' });
export const captureSource = {
  list: async () => ({ ok: true, runs: [] }),
  get: async id => current?.run.id === id ? { ok: true, ...current } : { ok: false, code: 'not_found' },
  status: refuse, sync: refuse, verify: refuse, create: refuse, event: refuse, mes: refuse,
};

const base64 = blob => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(',') + 1));
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(blob);
});

// ready：模型載完的 Promise；capture：scene/capture.js 的 shoot
export function mountCapturePage({ production, ready, capture }) {
  async function open(view) {
    current = view;
    await production.open(view.run.id);
    if (!await production.prepared()) throw new Error(`辨識相機沒有就緒：${production.cameras?.error ?? '批次已結束'}`);
  }
  window.factoryCapture = { ready: ready.then(() => true), open, async shoot({ view, operationId, attempt, tick }) {
    if (current?.run.id !== view.run.id) await open(view);
    current = view;
    await production.reload();
    const { run, state } = view;
    const operation = run.revisions.find(r => r.revision === state.revision).operations.find(o => o.id === operationId);
    if (!operation) throw new Error(`批次沒有工序 ${operationId}`);
    const { png, timing } = await capture({ run, operation, attempt, tick, replaced: state.operations[operationId].replaced });
    return { png: await base64(png), timing };
  } };
}
