// 草稿差異的 3D 預覽（P2-6）：依 layoutDiff 在地面標色，並把 Hermes 寫入工具的改動排隊播成動畫。
// 新增的模組從料區飛到停靠位，退回的飛回料區，搬移的從舊位置飛到新位置。工具結果先送回，動畫在畫面上依序播。
// 動畫只改物件的位置、朝向與縮放，不碰 visible（監視視角會用 visible 隔出區域）。
import * as THREE from 'three';
import { groupOf, unitBox } from './factory-layout.js';
import { KINDS, motionSchedule } from './layout-diff.js';
import { placedRail, railLegs } from './rail-modules.js';

export const kindColors = { kept: 0x5fb7c9, removed: 0xff6b6b, added: 0x74edaa, moved: 0xffcb56, reattached: 0xc29bff };
export const kindLabels = { kept: '保留', removed: '退回', added: '新增', moved: '移動', reattached: '改接' };
const paint = opacity => Object.fromEntries(KINDS.map(k => [k, new THREE.MeshBasicMaterial({
  color: kindColors[k], transparent: true, opacity, depthWrite: false, toneMapped: false, side: THREE.DoubleSide })]));
const fills = paint(.24), edges = paint(.9);
const lift = .05, edge = .16, halo = .45;

// 一個模組在地面上的範圍：機台、手臂、設備畫外框（比本體大一圈，才不會被機台蓋住），軌道沿著軌道中心線畫帶子
function footprint(row) {
  if (groupOf(row) === 'robot') { const { x, z } = row.pose; return { left: x - .8, right: x + .8, back: z - .8, front: z + .8 }; }
  return unitBox(row.type, row.pose);
}
function strip(group, material, [ax, az], [bx, bz], width, y) {
  const length = Math.hypot(bx - ax, bz - az);
  if (length < 1e-6) return;
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(length, width), material);
  mesh.rotation.set(-Math.PI / 2, 0, -Math.atan2(bz - az, bx - ax));
  mesh.position.set((ax + bx) / 2, y, (az + bz) / 2);
  mesh.renderOrder = 2; group.add(mesh);
}
function markModule(group, row, kind) {
  if (groupOf(row) === 'rail') {
    for (const [a, b] of railLegs(placedRail(row), true)) strip(group, edges[kind], a, b, .5, lift);
    return;
  }
  const b = footprint(row), l = b.left - halo, r = b.right + halo, k = b.back - halo, f = b.front + halo;
  const fill = new THREE.Mesh(new THREE.PlaneGeometry(r - l, f - k), fills[kind]);
  fill.rotation.x = -Math.PI / 2; fill.position.set((l + r) / 2, lift, (k + f) / 2); fill.renderOrder = 2; group.add(fill);
  for (const [a, c] of [[[l, k], [r, k]], [[r, k], [r, f]], [[r, f], [l, f]], [[l, f], [l, k]]]) strip(group, edges[kind], a, c, edge, lift + .01);
}

const poseOf = o => ({ x: o.position.x, z: o.position.z, yaw: o.rotation.y, scale: o.scale.x });
const smooth = t => t * t * (3 - 2 * t);
const turnBetween = (a, b) => Math.atan2(Math.sin(b - a), Math.cos(b - a));

// getObject(id)：場景裡這個模組的物件。staging()：料區的 { x, z }。onIdle：動畫播完時呼叫（「方案可確認」要等這一刻）。
export function createLayoutPreview({ modelRoot, getObject, staging, onIdle = () => {} }) {
  const overlay = new THREE.Group();
  overlay.userData.layoutOverlay = true; modelRoot.add(overlay);
  const tracks = new Map(); // 物件 → 還沒播完的動作 [{ kind, from, to, start, end }]，時間是 performance.now() 毫秒
  let queueEnd = 0;

  function place(object, { x, z, yaw, scale }, height = 0) {
    object.position.set(x, height, z); object.rotation.y = yaw; object.scale.setScalar(scale);
  }
  // 物件最後會停在哪：排隊中的取最後一個動作的終點，否則是現在的位置
  const settledPose = object => tracks.get(object)?.at(-1).to ?? poseOf(object);
  const yard = pose => ({ ...staging(), yaw: pose.yaw, scale: .35 });

  function step(object, s, now) {
    const t = smooth(Math.min(1, Math.max(0, (now - s.start) / (s.end - s.start))));
    const lerp = (a, b) => a + (b - a) * t;
    place(object, { x: lerp(s.from.x, s.to.x), z: lerp(s.from.z, s.to.z), yaw: s.from.yaw + turnBetween(s.from.yaw, s.to.yaw) * t,
      scale: lerp(s.from.scale, s.to.scale) }, Math.sin(Math.PI * t) * (s.kind === 'moved' ? 2 : 5));
  }
  function settle(object, s) {
    place(object, s.to);
    if (s.kind === 'removed') object.removeFromParent();
  }

  return {
    get busy() { return tracks.size > 0; },
    // 地面標色：before 是規劃起點（正式布局），after 是草稿。diff 為 null 時清掉
    mark(diff, before, after) {
      for (const child of [...overlay.children]) { child.geometry.dispose(); overlay.remove(child); }
      if (!diff) return;
      const rows = new Map([...before.modules, ...after.modules].map(r => [r.id, r]));
      const changed = diff.entries.filter(e => e.kind !== 'kept' || groupOf(rows.get(e.id)) !== 'rail');
      for (const e of changed) markModule(overlay, e.kind === 'removed' ? before.modules.find(r => r.id === e.id) : rows.get(e.id), e.kind);
    },
    // 一次寫入工具的改動：redraw 前記下舊位置與要退回的物件，redraw 後照 motionSchedule 排進隊伍
    play(diff, redraw) {
      const schedule = motionSchedule(diff), now = performance.now(), old = new Map();
      for (const s of schedule) if (s.kind !== 'added') {
        const object = getObject(s.id);
        if (object) old.set(s.id, { object, pose: settledPose(object) });
      }
      redraw();
      const start = Math.max(now, queueEnd);
      for (const s of schedule) {
        const object = s.kind === 'removed' ? old.get(s.id)?.object : getObject(s.id);
        if (!object || (s.kind === 'moved' && !old.has(s.id))) continue;
        if (s.kind === 'removed' && !object.parent) modelRoot.add(object);
        const to = s.kind === 'removed' ? yard(old.get(s.id).pose) : settledPose(object);
        const from = s.kind === 'added' ? yard(to) : old.get(s.id).pose;
        if (!tracks.has(object)) tracks.set(object, []);
        tracks.get(object).push({ kind: s.kind, from, to, start: start + s.start * 1000, end: start + s.end * 1000 });
        queueEnd = Math.max(queueEnd, start + s.end * 1000);
      }
      if (tracks.size) this.update(now);
    },
    // 每一格畫面在 updateScene 之後呼叫，蓋掉手臂等被時刻表擺好的位置
    update(now = performance.now()) {
      if (!tracks.size) return;
      for (const [object, steps] of tracks) {
        while (steps.length && steps[0].end <= now) settle(object, steps.shift());
        if (!steps.length) { tracks.delete(object); continue; }
        const [s] = steps;
        if (now >= s.start) step(object, s, now);
        else place(object, s.kind === 'added' ? { ...s.to, scale: 0 } : s.from); // 還沒輪到：新增的先藏起來，其他停在原位
      }
      if (!tracks.size) onIdle();
    },
    // 套用、捨棄或手動擺放前：剩下的動畫直接跳到終點
    finish() {
      if (!tracks.size) return;
      for (const [object, steps] of tracks) settle(object, steps.at(-1));
      tracks.clear(); queueEnd = 0; onIdle();
    },
  };
}
