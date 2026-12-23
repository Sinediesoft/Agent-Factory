// @ts-check
// 3D 模型（P8-2B）：載入 public/models 的 GLB，以及從樣板組出機台的加工動畫與 CNC 外殼。只建 Three.js 物件，掛到場景與點選登記由 factory-scene.js 做。
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

export const MODEL_FILES = { CNC: 'cnc', GRIND: 'grind', WIRE: 'wire', EDM: 'edm', CMM: 'cmm' };
const loader = new GLTFLoader();
const loadModel = name => new Promise((resolve, reject) =>
  loader.load(`${import.meta.env.BASE_URL}models/${name}.glb`, gltf => resolve(gltf.scene), undefined, reject));
// 5 種機台、手臂、軌道一起載，少一個就失敗；CNC 外殼另外載，失敗時 CNC 留原本的外形
export const loadTemplates = () => Promise.all([...Object.values(MODEL_FILES), 'robot', 'track']
  .map(name => loadModel(name).then(scene => [name, scene]))).then(Object.fromEntries);
export const loadShell = () => loadModel('cnc-l01-shell');

const MOVING_PARTS = {
  CNC: ['spindle-housing', 'spindle-chuck', 'cutting-tool'],
  GRIND: ['grinding-wheel', 'wheel-center', 'wheel-spindle', 'wheel-guard', 'coolant-nozzle'],
  WIRE: ['wire-guide-slide', 'upper-wire-head', 'wire-filament', 'lower-wire-head'],
  EDM: ['z-ram', 'electrode-holder', 'electrode'],
  CMM: ['probe-carriage', 'probe-quill', 'probe-stylus', 'probe-tip'],
};
const CONTACTS = { CNC: [0, 1.32, .87], GRIND: [-.245, 1.82, .59], WIRE: [-.30, 1.44, -.20], EDM: [0, 2.08, .7], CMM: [0, 1.80, .14] };
const COLORS = { CNC: 0xd97423, GRIND: 0xf09524, WIRE: 0x138fb2, EDM: 0x7447c4, CMM: 0x22a6a8 };

// 加工中會動的零件（記下原位）與接觸點的光圈、火花；火花只在機內監視與試播時看得到
export function machiningAnimation(group, type) {
  const parts = MOVING_PARTS[type].map(name => group.getObjectByName(name)).filter(Boolean)
    .map(mesh => ({ mesh, position: mesh.position.clone(), quaternion: mesh.quaternion.clone(),
      spin: (type === 'CNC' && mesh.name !== 'cutting-tool') || (type === 'GRIND' && ['grinding-wheel', 'wheel-center'].includes(mesh.name)) }));
  const effect = new THREE.Group(); effect.name = 'machining-effect';
  effect.position.set(...CONTACTS[type]); effect.visible = false;
  if (type !== 'CNC') effect.scale.setScalar(.38);
  const ring = new THREE.Mesh(new THREE.TorusGeometry(.14, .014, 7, 32),
    new THREE.MeshBasicMaterial({ color: COLORS[type], transparent: true, opacity: .72, depthWrite: false }));
  ring.name = 'machining-contact-ring'; ring.rotation.x = Math.PI / 2; effect.add(ring);
  const sparks = Array.from({ length: type === 'CMM' ? 0 : 8 }, (_, i) => {
    const mesh = new THREE.Mesh(new THREE.OctahedronGeometry(.035 + (i % 3) * .009),
      new THREE.MeshBasicMaterial({ color: COLORS[type], transparent: true, opacity: .8, depthWrite: false }));
    mesh.name = `machining-spark-${i}`; effect.add(mesh); return mesh;
  });
  group.add(effect);
  return { parts, effect, ring, sparks, contact: new THREE.Vector3(...CONTACTS[type]) };
}

// CNC 換上 CAD 外殼。machine 是 factory-scene 的機台紀錄（門、燈號會改指向外殼的零件）；onMesh 登記點選。回傳被外殼取代而拿掉的零件
export function installCadShell(group, template, machine, onMesh) {
  const shell = template.clone(true);
  shell.name = 'CadShell';
  shell.traverse(part => {
    if (!part.isMesh) return;
    part.castShadow = !part.material.transparent;
    part.receiveShadow = true;
    part.material.shadowSide = THREE.BackSide;
    if (part.material.transparent) part.material.depthWrite = false;
  });
  let replaced;
  if (shell.getObjectByName('CNC-L01-enclosure')) {
    // Earlier exports contain only the fixed enclosure. Keep the Blender doors and controls.
    const fixed = /^(rear-enclosure|roof|left-side|right-side|front-header|front-sill|interior-black|side-vent-\d+)$/;
    replaced = group.getObjectByName('MachineRoot').children.filter(part => fixed.test(part.name));
  } else {
    replaced = installRobodrillExterior(group, shell, machine);
  }
  for (const part of replaced) part.removeFromParent();
  group.add(shell);
  shell.traverse(part => { if (part.isMesh) onMesh(part); });
  return replaced;
}

function installRobodrillExterior(group, shell, machine) {
  const door = shell.getObjectByName('SlidingDoor');
  const doorPanel = shell.getObjectByName('DoorPanel');
  const lamps = {
    red: shell.getObjectByName('StackRed'),
    orange: shell.getObjectByName('StackOrange'),
    green: shell.getObjectByName('StackGreen'),
  };
  const hasStack = Object.values(lamps).some(Boolean);
  const lenses = hasStack ? lamps : { beacon: shell.getObjectByName('BeaconLens') };
  if (!door || !doorPanel || Object.values(lenses).some(mesh => !mesh?.isMesh)) {
    throw new Error('Incomplete CNC exterior');
  }
  // STEP paint can also be shared by the emergency stop and lettering.
  for (const mesh of Object.values(lenses)) mesh.material = mesh.material.clone();
  const panelSize = new THREE.Box3().setFromObject(doorPanel).getSize(new THREE.Vector3());
  machine.slidingDoor = door;
  machine.doorStroke = panelSize.x - .120;
  machine.lamps = lenses;
  return group.getObjectByName('MachineRoot').children
    .filter(part => !/^(cross-slide|table-t-slot|work-fixture|spindle-housing|spindle-chuck|cutting-tool)/.test(part.name));
}
