// @ts-check
// 主畫面的視角（P8-2B）：相機、拖曳旋轉縮放，以及全局檢視與模組編輯的取景。要看哪裡由操作頁決定（監視、試播直接擺 camera 與 controls）；
// 取像頁不用它，辨識相機在 vision-capture.js。
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { dockPlacement, sockets } from '../wire-layout.js';

export function createViewCamera(canvas) {
  const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 250);
  camera.position.set(25, 30, 29);
  const controls = new OrbitControls(camera, canvas);
  controls.target.set(-1, 0, 0);
  controls.enableDamping = true;
  controls.maxPolarAngle = Math.PI / 2.06;
  controls.minDistance = 6; controls.maxDistance = 150;
  controls.update();
  // 全局檢視的取景中心（產線座標）；使用者一拖曳就不再自動對焦
  const center = new THREE.Vector3();
  let auto = true;
  controls.addEventListener('start', () => { auto = false; });

  return {
    camera, controls,
    // 畫面大小改變時要不要重新取景（全局檢視、使用者沒動過視角）
    get auto() { return auto; },
    set auto(on) { auto = on; },
    // 全局檢視：整條產線（機台、庫位、軌道接口、手臂與標籤高度）剛好放進畫面，霧跟著距離拉遠
    overview(config, scale, fog) {
      const units = [...Object.values(config.stations), ...Object.values(config.stores), ...Object.values(config.service),
        ...config.layoutRails.flatMap(r => r.ports.map(({ p }) => ({ x: p[0], z: p[1] }))),
        ...Object.values(config.armPlacements).map(a => ({ x: a.position[0], z: a.position[1] }))];
      const xs = units.map(u => u.x), zs = units.map(u => u.z);
      center.set((Math.min(...xs) + Math.max(...xs)) / 2, 2, (Math.min(...zs) + Math.max(...zs)) / 2);
      const direction = (camera.aspect < 1.25 ? new THREE.Vector3(.30, .92, .70) : new THREE.Vector3(-.46, .57, 1)).normalize();
      const right = new THREE.Vector3(0, 1, 0).cross(direction).normalize();
      const up = direction.clone().cross(right);
      const tan = Math.tan(camera.fov * Math.PI / 360), tanX = tan * camera.aspect * .93, tanY = tan * .88;
      let left = Infinity, rightEdge = -Infinity, bottom = Infinity, top = -Infinity;
      for (const unit of units) for (const x of [-2.3, 2.3]) for (const z of [-2.3, 2.3]) for (const y of [0, 5.3]) {
        const delta = new THREE.Vector3(unit.x + x, y, unit.z + z).sub(center);
        const depth = delta.dot(direction), horizontal = delta.dot(right), vertical = delta.dot(up);
        left = Math.min(left, horizontal - depth * tanX); rightEdge = Math.max(rightEdge, horizontal + depth * tanX);
        bottom = Math.min(bottom, vertical - depth * tanY); top = Math.max(top, vertical + depth * tanY);
      }
      // Center the perspective frustum on the machinery, including its labels and near-side stores.
      center.addScaledVector(right, (rightEdge + left) / 2).addScaledVector(up, (top + bottom) / 2);
      const distance = scale * Math.max((rightEdge - left) / (2 * tanX), (top - bottom) / (2 * tanY));
      controls.target.copy(center).multiplyScalar(scale);
      camera.position.copy(controls.target).addScaledVector(direction, distance);
      controls.maxDistance = Math.max(150, distance * 1.2);
      camera.far = Math.max(250, distance + 80 * scale); camera.updateProjectionMatrix();
      fog.near = Math.max(65, distance); fog.far = Math.max(146, distance + 80 * scale);
      controls.update();
    },
    // 模組編輯：俯看擺放位置（線割看兩個原廠停靠位），wide 時看整個場地
    editor(pose, wide, type, floor, scale) {
      const positions = type === 'wire' ? [pose, ...sockets.map(dockPlacement), { x: 19, z: -1 }] : [pose];
      const xs = positions.map(p => p.x), zs = positions.map(p => p.z), pad = type === 'wire' ? 3 : 7;
      const x0 = wide ? -floor.width / 2 : Math.min(...xs) - pad, x1 = wide ? floor.width / 2 : Math.max(...xs) + pad;
      const z0 = wide ? -floor.depth / 2 : Math.min(...zs) - pad, z1 = wide ? floor.depth / 2 : Math.max(...zs) + pad;
      const middle = new THREE.Vector3((x0 + x1) / 2, 2, (z0 + z1) / 2);
      const direction = new THREE.Vector3(0, .85, .53).normalize();
      const up = new THREE.Vector3(0, direction.z, -direction.y);
      const tan = Math.tan(camera.fov * Math.PI / 360);
      let distance = 0;
      for (const x of [x0, x1]) for (const y of [0, 4.5]) for (const z of [z0, z1]) {
        const delta = new THREE.Vector3(x, y, z).sub(middle);
        const fit = Math.max(Math.abs(delta.x) / (tan * camera.aspect), Math.abs(delta.dot(up)) / tan);
        distance = Math.max(distance, delta.dot(direction) + fit);
      }
      controls.target.copy(middle).multiplyScalar(scale);
      camera.far = Math.max(250, (distance * 1.08 + 45) * scale); camera.updateProjectionMatrix();
      camera.position.copy(controls.target).addScaledVector(direction, distance * 1.08 * scale);
      camera.lookAt(controls.target); camera.updateMatrixWorld();
    },
    // 模型縮放後視角跟著：試播與編輯以原點等比放大（about 'origin'），全局檢視跟著產線中心平移，之後不再自動對焦
    rescale(from, to, about) {
      if (about === 'origin') {
        const ratio = to / from;
        camera.position.multiplyScalar(ratio); controls.target.multiplyScalar(ratio);
        return;
      }
      auto = false;
      const shift = center.clone().multiplyScalar(to - from);
      camera.position.add(shift); controls.target.add(shift);
    },
  };
}
