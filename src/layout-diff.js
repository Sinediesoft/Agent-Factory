// 布局差異（P2-6）：依模組 ID 比對規劃起點（正式布局）與草稿，3D 標色、草稿列的數量與動畫都讀這份。
//
// type Spot = { x, z, turn, dock?: string|null, links?: string[] }   layoutSnapshot 的位置與連接：機台、手臂、設備記停靠位，軌道記相鄰軌道
// type Kind = 'kept' | 'removed' | 'added' | 'moved' | 'reattached'
//   moved：位置或朝向變了。reattached：位置沒變，接的停靠位或相鄰軌道變了（例如旁邊的停靠支軌拿掉了）。
// type Entry = { id, type, kind, before: Spot|null, after: Spot|null }
// type LayoutDiff = { entries: Entry[], counts: Record<Kind, number>, stock: Record<type, number> }
//   每個模組只出現一次。stock 是已配置量的變化：正數從庫存調出，負數退回庫存，只列有變的型號。
import { layoutSnapshot, placedCounts } from './factory-layout.js';

export const KINDS = ['kept', 'removed', 'added', 'moved', 'reattached'];

const spots = layout => new Map(layoutSnapshot(layout).modules.map(({ id, type, x, z, turn, dock, links }) =>
  [id, { type, spot: links ? { x, z, turn, links } : { x, z, turn, dock } }]));
const samePlace = (a, b) => a.x === b.x && a.z === b.z && a.turn === b.turn;
const sameLink = (a, b) => (a.dock ?? null) === (b.dock ?? null) && String(a.links ?? '') === String(b.links ?? '');

export function layoutDiff(before, after) {
  const was = spots(before), now = spots(after), entries = [];
  for (const [id, { type, spot }] of was) if (!now.has(id)) entries.push({ id, type, kind: 'removed', before: spot, after: null });
  for (const [id, { type, spot }] of now) {
    const old = was.get(id)?.spot;
    const kind = !old ? 'added' : !samePlace(old, spot) ? 'moved' : !sameLink(old, spot) ? 'reattached' : 'kept';
    entries.push({ id, type, kind, before: old ?? null, after: spot });
  }
  const counts = Object.fromEntries(KINDS.map(k => [k, entries.filter(e => e.kind === k).length]));
  const a = placedCounts(before), b = placedCounts(after);
  const stock = Object.fromEntries(Object.keys(b).filter(t => b[t] !== a[t]).map(t => [t, b[t] - a[t]]));
  return { entries, counts, stock };
}

// 一次寫入的動畫排程：先退回、再搬移、最後新增，一個模組一段。每段 step 秒，總長超過 budget 秒時平均縮短。
// 回 [{ id, kind, start, end }]，秒數從 0 起算。保留與改接的模組不動。
export function motionSchedule(diff, { step = 0.6, budget = 10 } = {}) {
  const moving = ['removed', 'moved', 'added'].flatMap(kind => diff.entries.filter(e => e.kind === kind));
  const length = Math.min(step, budget / Math.max(1, moving.length));
  return moving.map(({ id, kind }, i) => ({ id, kind, start: i * length, end: (i + 1) * length }));
}
