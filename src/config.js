// All dimensions and non-cutting times are synthetic demonstration values.
export const factoryFloor = {width:65,depth:50};
// 示範單價（萬元），只供方案估價（P2-7），不是報價。軌道以段計。鍵是 factory-layout.js 的型錄類型。
export const demoPrices = Object.freeze({
  wire: 450, rough: 380, feature: 420, finish: 460, grind: 260, edm: 520, cmm: 300, robot: 180,
  straight: 6, curve: 5, ring: 8, junction: 25, dock: 4, handoff: 35, toolrack: 60,
});

const cncStation = (x, label) => ({
  zone: 'CNC', type: 'CNC', label, x, z: -19, dock: [x + .16, -14.95],
});

// 版本化配方（主企劃 6.1）。gripper 是把工件送進這道工序時手臂要用的爪；送成品入庫用最後一道的爪。
// machines 是出廠示範布局的機台，實際布局由 factoryConfig 依場上接軌的機台重填。
// 工時沿用 PHONE-MOLD-6 同名工序的示範值。
const STEPS = {
  ROUGH: { id: 'ROUGH', title: '粗加工', machines: ['CNC-L01', 'CNC-R01'], seconds: [240, 480], labels: ['外形 / 平面', '型腔 / 大量減料'], gripper: 'ROUGH' },
  GRIND: { id: 'GRIND', title: '平面研磨', machines: ['GRIND-01'], seconds: [240], labels: ['平面研磨'], gripper: 'ROUGH' },
  WIRE: { id: 'WIRE', title: '線割', machines: ['WIRE-01'], seconds: [480], labels: ['線割'], gripper: 'PROTECT' },
  R02: { id: 'R02', title: '特徵加工', machines: ['CNC-R02'], seconds: [360], labels: ['指定特徵加工'], gripper: 'PROTECT' },
  EDM: { id: 'EDM', title: '放電', machines: ['EDM-01'], seconds: [600], labels: ['放電'], gripper: 'PROTECT' },
  L02: { id: 'L02', title: '精加工', machines: ['CNC-L02'], seconds: [420], labels: ['最終指定精加工'], gripper: 'PROTECT' },
  CMM: { id: 'CMM', title: '三次元品檢', machines: ['CMM-01'], seconds: [180], labels: ['三次元尺寸品檢'], gripper: 'PROTECT' },
};
const recipe = (id, version, code, title, steps) =>
  Object.freeze({ id, version, code, title, route: steps.map(step => STEPS[step]) });
const phoneMold = recipe('PHONE-MOLD-6', '1.74-cmm-synthetic', 'PM6', '手機外殼模具工件',
  ['ROUGH', 'GRIND', 'WIRE', 'R02', 'EDM', 'L02', 'CMM']);
export const RECIPES = Object.freeze({
  'PHONE-MOLD-6': phoneMold,
  'SIMPLE-PLATE': recipe('SIMPLE-PLATE', '1.0-synthetic', 'SP3', '簡易模板', ['ROUGH', 'GRIND', 'CMM']),
  'PRECISION-CORE': recipe('PRECISION-CORE', '1.0-synthetic', 'PC6', '精密模仁',
    ['ROUGH', 'GRIND', 'WIRE', 'EDM', 'L02', 'CMM']),
});
// 數量上限是 RAW 料倉的 6 格。SO-001 的交期見主企劃第 3 節。SO-002、SO-003 在出廠布局模擬完工 161.5、167.1 分鐘
// （P2-0 實測），交期取 180 分鐘，正常換線可以準時。
export const ORDERS = Object.freeze({
  'SO-001': Object.freeze({ id: 'SO-001', recipe: phoneMold, quantity: 6, dueMinutes: 240 }),
  'SO-002': Object.freeze({ id: 'SO-002', recipe: RECIPES['SIMPLE-PLATE'], quantity: 6, dueMinutes: 180 }),
  'SO-003': Object.freeze({ id: 'SO-003', recipe: RECIPES['PRECISION-CORE'], quantity: 4, dueMinutes: 180 }),
});

export const DEMO = Object.freeze({
  kind: 'synthetic_demo',
  version: 'mvp-0.2-cmm',
  quantumSeconds: 0.1,
  travelSpeedMps: 0.5,
  sharedArcRadiusM: 2,
  railHeightM: 0.2,
  mainSegmentM: 11,
  areaSegmentM: 2,
  branchLengthM: 4,
  turntable: { enterS: 2, settleS: 1, rotateS: 5, confirmS: 1, clearS: 2, radiusM: 1.1 },
  dock: { approachS: 2, reverseS: 2 },
  cnc: { doorOpenS: 3, doorCloseS: 3, reachInS: 4, retreatS: 4,
    gripCloseS: 2, gripOpenS: 2, fixtureClampS: 2, fixtureReleaseS: 2,
    alignS: 2, placeS: 3, extractS: 3 },
  other: { guardOpenS: 2, guardCloseS: 2, reachS: 3, retreatS: 3,
    gripS: 2, releaseS: 2, placeS: 3, extractS: 3, fixtureS: 2 },
  storage: { reachS: 3, retreatS: 3, gripS: 2, releaseS: 2, placeS: 3, extractS: 3 },
  tool: { installS: 7, removeS: 5, verifyS: 2 },
  stockCapacity: { RAW: 6, WIP: 6, FG: 6 },
  initialStock: { RAW: 6, WIP: 0, FG: 0 },
  armStart: { R1: 'I1', R2: 'I2' },
  branchOrder: ['CNC', 'GRIND', 'WIRE', 'EDM', 'LOGISTICS', 'SERVICE'],
  branchPoints: {
    CNC: [-11, -7], GRIND: [0, -10], WIRE: [11, -7],
    EDM: [11, 7], LOGISTICS: [0, 10], SERVICE: [-11, 7],
  },
  stations: {
    'CNC-L01': cncStation(-17, '粗加工 A'),
    'CNC-R01': cncStation(-10.5, '粗加工 B'),
    'CNC-L02': cncStation(-23, '最終精加工'),
    'CNC-R02': cncStation(-4.8, '特徵加工'),
    'CMM-01': { zone: 'CNC', x: -28.75, z: -19, dock: [-28.59, -14.95], type: 'CMM', label: '三次元品檢' },
    'GRIND-01': { zone: 'GRIND', x: 2, z: -21, dock: [2, -17], type: 'GRIND', label: '平面研磨' },
    'WIRE-01': { zone: 'WIRE', x: 16.30, z: -15.5, dock: [16, -11.5], type: 'WIRE', label: '線割' },
    'EDM-01': { zone: 'EDM', x: 16, z: -1, dock: [16, 3], type: 'EDM', label: '放電' },
  },
  stores: {
    RAW: { zone: 'RAW', branch: 'LOGISTICS', x: -3, z: 22.60, dock: [-3, 20], label: '原料 6 格' },
    WIP: { zone: 'WIP', branch: 'LOGISTICS', x: 2, z: 23.60, dock: [2, 21], label: '在製品 6 槽' },
    FG: { zone: 'FG', branch: 'LOGISTICS', x: 7, z: 22.60, dock: [7, 20], label: '成品 6 格' },
  },
  service: {
    T1: { zone: 'SERVICE', x: -15, z: 1.5 }, T2: { zone: 'SERVICE', x: -15, z: 12.5 },
    I1: { zone: 'SERVICE', x: -20, z: 4 }, I2: { zone: 'SERVICE', x: -20, z: 10 },
  },
  tools: [
    { id: 'GRIP-ROUGH-01', kind: 'ROUGH', slot: 'S-ROUGH-01', dock:'T1' },
    { id: 'GRIP-ROUGH-02', kind: 'ROUGH', slot: 'S-ROUGH-02', dock:'T2' },
    { id: 'GRIP-PROTECT-01', kind: 'PROTECT', slot: 'S-PROTECT-01', dock:'T1' },
    { id: 'GRIP-PROTECT-02', kind: 'PROTECT', slot: 'S-PROTECT-02', dock:'T2' },
  ],
  recipe: { ...phoneMold, quantity: 6 },
});

// 路由版本（P7-1）。新方案一律用通用路網，同一輪比較才有同一個基準。
// shipped：出廠布局沿用原本的固定時刻表，只給沒有記版本的舊批次重播。
export const ROUTING = Object.freeze({ network: 'network-v1', shipped: 'shipped-v0' });

export const secondsToTicks = (seconds, config = DEMO) => Math.ceil(seconds / config.quantumSeconds);
export const ticksToSeconds = (ticks, config = DEMO) => ticks * config.quantumSeconds;

export function stationZone(id, config = DEMO) {
  if (config.stations[id]) return config.stations[id].zone;
  if (config.stores[id]) return id;
  if (config.service[id]) return 'SERVICE';
  throw new Error(`Unknown location ${id}`);
}

export function branchFor(id, config = DEMO) {
  const zone = stationZone(id, config);
  return ['RAW', 'WIP', 'FG'].includes(zone) ? 'LOGISTICS' : zone;
}

export function pointFor(id, config = DEMO) {
  const item = config.stations[id] || config.stores[id] || config.service[id];
  if (!item) throw new Error(`Unknown point ${id}`);
  if (item.dock) return item.dock;
  return [item.x, item.z];
}
