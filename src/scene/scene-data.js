// 3D 要播的資料（P8-2B）：播哪一批、批次某一版的時刻表、動畫要的索引、要看的範圍。純資料，不碰 DOM 與 Three.js，操作頁與取像頁共用。
import { runLayout } from '../plan-state.js';
import { FINAL, LIVE } from '../production-driver.js';
import { operationsOf, routingOf } from '../production-run.js';
import { robotTrial } from '../robot-motion.js';
import { createResourceCache } from './resource-cache.js';

/**
 * 監視與試播要看的範圍：一般（全部）、機外監視某一區、機內監視某一台、上下料試播某一台與那一件。辨識截圖一律用一般
 * @typedef {{kind:'plain'}|{kind:'exterior',targets:string[]}|{kind:'interior',target:string}|{kind:'trial',station:string,piece:string}} SceneView
 */
export const PLAIN_VIEW = Object.freeze({ kind: 'plain' });

// 動畫逐幀要查的時段：每台機台的加工、每個轉盤的轉動，以及每支手臂的試播區間
export function indexRun(run) {
  const processSpans = Object.fromEntries(Object.keys(run.config.stations).map(id =>
    [id, run.spans.filter(span => span.category === 'process' && span.station === id)]));
  const rotors = run.config.railNetwork ? run.config.layoutRails.filter(r => r.rotor).map(r => r.id) : run.config.branchOrder;
  const turntableSpans = Object.fromEntries(rotors.map(id =>
    [id, run.spans.filter(span => span.category === 'turntable' && span.resources.includes('turntable:' + id))]));
  const armTrials = Object.fromEntries(Object.keys(run.config.armStart).map(id => [id, robotTrial(run, id)]));
  return { processSpans, turntableSpans, armTrials };
}

// 3D 播哪一批：生產與停線一定播批次；完成或終止後回看，草稿有改動或在編輯時改看草稿。回批次代號，null 是播草稿或正式布局
export function sceneSource(batch, { dirty, editing }) {
  if (!batch?.run.layout) return null;
  const status = batch.state.status;
  return LIVE.has(status) || (FINAL.has(status) && !dirty && !editing) ? batch.run.id : null;
}

// 批次不存時刻表（D4）：用快照的布局重跑，第 2 版起帶那一版累計的隔離（P3-6）。程式改過、算出的工序跟批次不同時 recomputed 是 true。
// 重跑的結果放快取（P8-1C）：inUse() 回使用中的 [批次代號, 版次]，不淘汰；閒置的超過 limit 才淘汰，沒命中再從快照重跑
export function createBatchRuns({ limit, inUse }) {
  const key = (id, revision) => `${id}:${revision}`;
  const cache = createResourceCache({ limit, pinned: k => inUse().some(([id, revision]) => key(id, revision) === k), build(k, { run, revision }) {
    const r = run.revisions.find(x => x.revision === revision);
    const out = runLayout(run.layout, run.orderId, run.resources, { routing: routingOf(run), isolate: r.isolate ?? [] });
    const same = Boolean(out.run.stats) && JSON.stringify(operationsOf(out.run)) === JSON.stringify(r.operations);
    return { ...out, recomputed: !same };
  } });
  return (run, revision) => cache.get(key(run.id, revision), { run, revision });
}
