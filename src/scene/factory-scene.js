// @ts-check
// 共用 3D 場景（P8-2B）：渲染器、燈光、地板、軌道、機台、手臂、治具、工件與工件標記貼圖，操作頁與取像頁共用。
// 只接收場景資料（布局、時刻表索引、某個 tick 的狀態、批次快照），不查帳、不改草稿；視角、時間與畫面上的標籤由呼叫端管。
//   load(onModels)           載入模型；必要的 7 個裝好時呼叫 onModels，回傳 CNC 外殼的載入錯誤（成功是 null），必要模型失敗就擲錯
//   show(shown)              換布局 { config, layout, floor, index }：裝上新的、拿掉沒有的、搬過的移位；拿掉的離開場景才釋放
//   update(state, { view, batch })  把場景設到這個狀態；view 是監視與試播的範圍（scene-data.js 的 SceneView），batch 是 3D 正在播的批次（工件標記用）
//   cutaway(view, state)     監視與試播的剖面，換視角時呼叫（逐幀的 update 不重做）
//   rig                      辨識相機（vision-capture.js），拍的是這個場景
// 建立物件與材質的順序就是繪製時同深度的先後，跟抽出前的 app.js 一樣，辨識截圖才會逐位元相同。
import * as THREE from 'three';
import { prepareZXingModule, writeBarcode } from 'zxing-wasm/writer';
import zxingWriterWasm from 'zxing-wasm/writer/zxing_writer.wasm?url';
import { fixturePosition, frontFixture, gripOffset, poseFrontRobot, poseMachineDoor, stationPoint } from '../cnc-front-transfer.js';
import { armColor, lightTrack, makeFactoryFloor } from '../factory-display.js';
import { catalog, groupOf } from '../factory-layout.js';
import { fixtureModel, handoffTopY } from '../fixture-model.js';
import { edmDischarging, edmSurfaceProgress, machiningFrame, wheelOnStock, wireSlotLength } from '../machining-animation.js';
import { updateMachineLamp } from '../machine-status.js';
import { railModel } from '../rail-model.js';
import { armPose, storeSlot, toolSeat } from '../robot-motion.js';
import { textureFor } from '../scenario-readings.js';
import { createCaptureRig } from '../vision-capture.js';
import { moduleBase } from '../wire-layout.js';
import { MARK, dataMatrixSymbol, drawMark, markFootprint, markOf } from '../workpiece-marking.js';
import { MODEL_FILES, installCadShell, loadShell, loadTemplates, machiningAnimation } from './models.js';
import { createResourceCache } from './resource-cache.js';

// 機內監視時，被選的那台只留下這些零件（剖開機殼）
const INTERIOR = /^(cross-slide|table-t-slot|work-fixture|spindle-housing|spindle-chuck|cutting-tool|grinder-bed|grinder-column|magnetic-chuck|chuck-line.*|wheel-spindle|grinding-wheel|wheel-center|wheel-index|wheel-guard|coolant-nozzle|coolant-line|dielectric-tank|dielectric-basin|tank-rim|wire-guide-.*|wire-bed-.*|lower-wire-head|upper-wire-head|wire-filament|fixture-block|ram-sleeve.*|z-ram|electrode-holder|electrode|cmm-(?!depth-enclosure).*|probe-.*|machining-.*)$/;
const today = () => { const d = new Date(); return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(n => String(n).padStart(2, '0')).join(''); };

/** @param {{ canvas: HTMLCanvasElement, scale: number, shown: { config: any, layout: any, floor: { width: number, depth: number }, index: { processSpans: any, turntableSpans: any } } }} options */
export function createFactoryScene({ canvas, scale, shown: initial }) {
  let shown = initial;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x0d1927);
  const fog = new THREE.Fog(scene.background, 67, 148);
  scene.fog = fog;
  const root = new THREE.Group(); scene.add(root);
  root.scale.setScalar(scale);
  // 辨識相機（P4-3，D3、D7）：每台機台一個，夾具正上方往下拍，離屏渲染不動主畫面；姿態跟著目前的縮放
  const rig = createCaptureRig({ THREE, renderer, scene, scale: () => root.scale.x });

  scene.add(new THREE.HemisphereLight(0xe4eff6, 0x77828a, 1.65));
  const key = new THREE.DirectionalLight(0xfff2dd, 2.15); key.position.set(-16, 30, 12);
  key.castShadow = true; key.shadow.mapSize.set(2048, 2048); key.shadow.camera.left = -36 * scale; key.shadow.camera.right = 36 * scale;
  key.shadow.camera.top = 32 * scale; key.shadow.camera.bottom = -32 * scale; key.shadow.camera.far = 90; scene.add(key);
  const fill = new THREE.DirectionalLight(0xb2d1e3, 1.25); fill.position.set(25, 18, -18); scene.add(fill);

  // 地板跟著草稿的場地大小重畫
  let floorMesh = null;
  function syncFloor() {
    const { floor } = shown;
    if (floorMesh?.userData.width === floor.width && floorMesh.userData.depth === floor.depth) return;
    if (floorMesh) { floorMesh.removeFromParent(); floorMesh.material.map.dispose(); floorMesh.material.dispose(); floorMesh.geometry.dispose(); }
    floorMesh = makeFactoryFloor(renderer, floor); floorMesh.userData = { width: floor.width, depth: floor.depth }; root.add(floorMesh);
  }
  syncFloor();

  const railMeshes = new Map(), railTemplates = new Map(), turntableRotors = new Map();
  let templates = null, cadTemplate = null;
  function railTemplate(shape) {
    if (!railTemplates.has(shape)) railTemplates.set(shape, railModel(shape, templates?.track));
    return railTemplates.get(shape);
  }
  function syncRails(reload = false) {
    const { config, layout } = shown;
    if (reload) {
      for (const group of railMeshes.values()) {
        group.removeFromParent();
        group.traverse(n => { if (n.isInstancedMesh) n.dispose(); });
      }
      railMeshes.clear(); railTemplates.clear();
    }
    turntableRotors.clear();
    for (const [id, group] of railMeshes) if (!layout.modules.some(r => r.id === id)) { group.removeFromParent(); railMeshes.delete(id); }
    for (const row of layout.modules.filter(row => groupOf(row) === 'rail')) {
      let group = railMeshes.get(row.id);
      if (!group) {
        group = railTemplate(row.shape).clone(true); root.add(group); railMeshes.set(row.id, group);
      }
      group.position.set(row.pose.x, 0, row.pose.z); group.rotation.y = row.pose.turn * Math.PI / 2;
      const rotor = group.getObjectByName('module-rotor');
      if (rotor) turntableRotors.set(config.railNetwork ? row.id : row.id.slice(4), { rotor, baseYaw: group.rotation.y });
    }
  }
  syncRails();

  function box(w, h, d, color, x, y, z, metalness = 0.12) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshStandardMaterial({ color, metalness, roughness: .65 }));
    mesh.position.set(x, y, z); root.add(mesh); return mesh;
  }
  const machineMeshes = {};
  const pickTargets = [];
  function registerPick(mesh, id) {
    mesh.userData.machinePickId = id;
    pickTargets.push(mesh);
  }
  function makeFallbackLamp(x, z) {
    const group = new THREE.Group(); group.position.set(x, 3.03, z);
    for (const [name, height] of /** @type {[string, number][]} */ ([['green', .13], ['orange', .34], ['red', .55]])) {
      const lens = new THREE.Mesh(new THREE.CylinderGeometry(.21, .21, .19, 20),
        new THREE.MeshStandardMaterial({ color: 0x45535c, emissive: 0x000000, roughness: .25 }));
      lens.name = `Status${name[0].toUpperCase()}${name.slice(1)}`; lens.position.y = height; group.add(lens);
    }
    root.add(group);
    return { group, lamps: Object.fromEntries(['red', 'orange', 'green'].map(name => [name, group.getObjectByName(`Status${name[0].toUpperCase()}${name.slice(1)}`)])) };
  }
  // 模型載入前（或載入失敗）的簡化外形
  for (const [id, m] of Object.entries(shown.config.stations)) {
    const body = box(m.type === 'CNC' ? 3.5 : 3.8, 2.7, m.type === 'CNC' ? 3 : 3.3, 0x3a596b, m.x, 1.35, m.z);
    const roof = box(2.5, .18, 2.1, m.type === 'CNC' ? 0x2a8db2 : 0x5d849b, m.x, 2.78, m.z);
    const door = box(2.6, 1.45, .18, 0x88c8d8, m.x, .95, m.z + 1.55, .35);
    machineMeshes[id] = { door, roof, fallback: [body, roof, door] };
    const status = makeFallbackLamp(m.x + 1.35, m.z - .6);
    machineMeshes[id].lamps = status.lamps;
    machineMeshes[id].fallback.push(status.group);
    for (const part of machineMeshes[id].fallback) {
      const [x, z] = stationPoint(m, part.position.x - m.x, part.position.z - m.z);
      part.position.x = x; part.position.z = z; part.rotation.y = m.yaw ?? 0;
    }
    for (const mesh of [body, roof, door, ...Object.values(status.lamps)]) registerPick(mesh, id);
  }
  for (const [id, s] of Object.entries(shown.config.stores)) {
    box(3.8, .6, 2.4, id === 'RAW' ? 0x4e819b : id === 'FG' ? 0x41795f : 0x796b9f, s.x, .3, s.z);
    box(3.9, .12, 2.5, 0x6a8799, s.x, .68, s.z);
    box(3.9, .45, .86, 0x6a8799, s.x, .965, s.z + .52);
  }
  const dockTools = {};
  // 固定換爪站 T1、T2 的夾爪。換爪架的夾爪畫在架子模型上（fixture-model.js）
  for (const tool of shown.config.tools.filter(t => ['T1', 'T2'].includes(t.dock))) {
    const seat = toolSeat(shown.config, tool.dock, tool.kind);
    const x = seat.x + .12 * Math.cos(seat.yaw), z = seat.z - .12 * Math.sin(seat.yaw);
    box(.46, .20, .46, 0x394651, x, .10, z);
    box(.16, .80, .16, 0x697985, x, .60, z);
    const cradle = box(.24, .12, .35, 0x434e57, x, seat.y - .20, z);
    cradle.rotation.y = seat.yaw;
    dockTools[tool.id] = { seat };
  }
  const armMeshes = {}, fixtureMeshes = {}, fixtureTemplates = {};
  const fixtureTemplate = type => fixtureTemplates[type] ??= fixtureModel(type);
  for (const id of Object.keys(shown.config.armPlacements)) {
    const { config } = shown, color = armColor(id);
    const group = new THREE.Group(); root.add(group);
    const mat = new THREE.MeshStandardMaterial({ color, metalness: .65, roughness: .3 });
    const base = new THREE.Mesh(new THREE.CylinderGeometry(.55, .7, .4, 16), mat); base.position.y = config.railHeightM + .2; group.add(base);
    const column = new THREE.Mesh(new THREE.CylinderGeometry(.16, .2, 2.1, 12), mat); column.position.y = config.railHeightM + 1.3; group.add(column);
    const boom = new THREE.Mesh(new THREE.BoxGeometry(1.75, .22, .24), mat); boom.position.set(.85, config.railHeightM + 2.3, 0); group.add(boom);
    const claw = new THREE.Mesh(new THREE.BoxGeometry(.5, .5, .5), new THREE.MeshStandardMaterial({ color: 0xddebf3, metalness: .7, roughness: .25 })); claw.position.set(1.7, config.railHeightM + 1.97, 0); group.add(claw);
    armMeshes[id] = { group, claw };
  }

  const moduleBaseGeometry = new THREE.BoxGeometry(moduleBase.width, .08, moduleBase.depth);
  const moduleBaseMaterial = new THREE.MeshStandardMaterial({ color: 0x77888b, roughness: .9 });
  // 拆下的機台與手臂、模型裝好後換掉的簡化外形、被 CNC 外殼取代的零件：離開場景圖才釋放，
  // 因為改動動畫會把拆掉的機台暫時放回場景開到旁邊。只釋放它自己的材質與幾何，跟模型範本共用的不動
  const shared = new WeakSet([moduleBaseGeometry, moduleBaseMaterial]), retired = new Set();
  const share = template => template.traverse(node => { if (node.geometry) shared.add(node.geometry); if (node.material) shared.add(node.material); });
  function sweep() {
    for (const object of retired) {
      if (object.parent) continue;
      retired.delete(object);
      object.traverse(node => {
        if (node.geometry && !shared.has(node.geometry)) node.geometry.dispose();
        if (node.material && !shared.has(node.material)) node.material.dispose();
      });
    }
  }
  function mountStation(id, station, template) {
    for (const part of machineMeshes[id]?.fallback ?? []) { root.remove(part); retired.add(part); }
    for (let i = pickTargets.length - 1; i >= 0; i--)
      if (pickTargets[i].userData.machinePickId === id) pickTargets.splice(i, 1);
    const group = template.clone(true);
    group.traverse(node => { if (node.isMesh) { node.castShadow = true; node.receiveShadow = true; if (node.material) node.material = node.material.clone(); } });
    const base = new THREE.Mesh(moduleBaseGeometry, moduleBaseMaterial);
    base.position.y = -.038; base.name = 'module-foundation'; base.receiveShadow = true; group.add(base);
    group.position.set(station.x, 0, station.z); group.rotation.y = station.yaw ?? 0; root.add(group);
    const doorL = group.getObjectByName('Door_L'), doorR = group.getObjectByName('Door_R');
    const slidingDoor = group.getObjectByName('SlidingDoor');
    machineMeshes[id] = { group, slidingDoor, doorStroke: slidingDoor?.userData.stroke, gate: group.getObjectByName('TankGate'),
      doorL, doorR, closedL: doorL?.position.x, closedR: doorR?.position.x,
      lamps: { red: group.getObjectByName('StatusRed'), orange: group.getObjectByName('StatusYellow'), green: group.getObjectByName('StatusGreen') },
      machining: machiningAnimation(group, station.type) };
    group.traverse(node => { if (node.isMesh && !node.name.startsWith('machining-')) registerPick(node, id); });
  }
  function mountArm(id) {
    if (armMeshes[id]) { armMeshes[id].group.removeFromParent(); retired.add(armMeshes[id].group); }
    const group = templates.robot.clone(true);
    group.traverse(node => { if (node.isMesh) { node.castShadow = true; node.receiveShadow = true; node.material = node.material.clone(); } });
    root.add(group);
    armMeshes[id] = { group, shoulder: group.getObjectByName('Shoulder'), elbow: group.getObjectByName('Elbow'),
      wrist: group.getObjectByName('Wrist'), toolRough: group.getObjectByName('ToolRough'),
      toolProtect: group.getObjectByName('ToolProtect'),
      jaws: group.getObjectsByProperty('isMesh', true).filter(mesh => /^(rough|protect)-jaw/.test(mesh.name)) };
    const band = group.getObjectByName('arm-id-band');
    band.material.color.set(armColor(id));
    band.material.emissive.copy(band.material.color).multiplyScalar(.10);
  }
  const shellOn = (id, template) => {
    for (const part of installCadShell(machineMeshes[id].group, template, machineMeshes[id], part => registerPick(part, id))) retired.add(part);
  };

  const workpieceMeshes = {};
  // 工件做完線割、放電之後要一直帶著切痕；配方沒有這道工序（SO-002）時永遠不畫。換單重畫時重算
  let wireStage, edmStage;
  function syncStages() {
    const after = id => { const i = shown.config.recipe.route.findIndex(step => step.id === id); return i < 0 ? Infinity : i + 1; };
    wireStage = after('WIRE'); edmStage = after('EDM');
  }
  syncStages();
  // 線割切痕與放電凹痕避開頂面的微碼與序號（P4-1）：切痕走序號與微碼中間，凹痕放在右邊那一條
  const footprint = markFootprint(), kerfZ = (footprint.serialBottom + footprint.symbolTop) / 2;
  const sinkMarkGeometry = new THREE.PlaneGeometry(.16, .16);
  const kerfGeometry = new THREE.PlaneGeometry(1, .012);
  const kerfMaterial = new THREE.MeshBasicMaterial({ color: 0x343a3d });
  for (let i = 0; i < 6; i++) {
    const material = new THREE.MeshStandardMaterial({ color: 0xb5c8d2, metalness: .76, roughness: .28 });
    // 頂面（BoxGeometry 第 3 面）貼標記，貼圖好了才換上；其他面是金屬色
    const top = new THREE.MeshStandardMaterial({ color: 0xc9d4da, metalness: .35, roughness: .45 });
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(.75, .18, .5), [material, material, top, material, material, material]); root.add(mesh);
    const kerf = new THREE.Mesh(kerfGeometry, kerfMaterial);
    kerf.rotation.x = -Math.PI / 2;
    kerf.visible = false;
    mesh.add(kerf);
    mesh.userData.kerf = kerf;
    const mark = new THREE.Mesh(sinkMarkGeometry, new THREE.MeshBasicMaterial({
      color: 0x524237, transparent: true, depthWrite: false,
    }));
    mark.rotation.x = -Math.PI / 2;
    mark.position.set(.375 - .16 / 2 - .01, .091, .25 - .16 / 2 - .04);
    mark.visible = false;
    mesh.add(mark);
    mesh.userData.sinkMark = mark;
    workpieceMeshes[`P${String(i + 1).padStart(2, '0')}`] = mesh;
  }
  // 工件標記（P4-1）：依批次的配方代碼與日期（沒有批次時是目前工單與今天）。錯件在人工換件前，機台裡那件畫別件的標記。
  // 字元混淆只在辨識截圖那一次（P4-3），畫面上不畫
  prepareZXingModule({ overrides: { locateFile: (path, prefix) => path.endsWith('.wasm') ? zxingWriterWasm : prefix + path }, fireImmediately: true });
  // 標記的字型由場景自己登記：取像頁不一定載控制台的 CSS（style.css 的 @font-face），少了它序號會畫成備用字型而讀不出來
  document.fonts.add(new FontFace('Barlow Condensed', `url(${import.meta.env.BASE_URL}fonts/barlow-condensed-bold-latin.woff2)`, { weight: '700', style: 'normal' }));
  // 貼圖放快取（P8-1C）：工件頂面正在用的、取像正在等的不淘汰，閒置的留 32 張，淘汰時釋放 GPU 資源
  const white = new THREE.Color(0xffffff), capturing = new Map(); // capturing：取像中的貼圖鍵 → 幾次
  const workpieceList = () => Object.values(workpieceMeshes);
  const markTextures = createResourceCache({ limit: 32,
    pinned: key => capturing.has(key) || workpieceList().some(m => m.userData.markKey === key),
    release(texture, key) { texture.dispose(); for (const m of workpieceList()) if (m.userData.markKey === key) delete m.userData.markKey; },
    async build(key, mark) {
      try {
        await document.fonts.load(MARK.font);
        const canvas = document.createElement('canvas'); canvas.width = MARK.width; canvas.height = MARK.height;
        drawMark(canvas.getContext('2d'), { symbol: await dataMatrixSymbol(writeBarcode, mark.code), serial: mark.serial });
        const texture = new THREE.CanvasTexture(canvas); texture.colorSpace = THREE.SRGBColorSpace; texture.anisotropy = 8;
        return texture;
      } catch (error) { console.error('工件標記貼圖產生失敗', mark.code, error); throw error; }
    } });
  function pieceMark(id, p, state, batch) {
    if (!batch) return markOf({ recipeCode: shown.config.recipe.code, date: today(), piece: id });
    const ops = batch.run.revisions.find(r => r.revision === batch.state.revision).operations;
    const swapped = batch.run.scenario.inject.filter(x => x.kind === 'swap' && x.at.piece === id)
      .map(x => ops.find(op => op.piece === id && op.step === x.at.step))
      .find(op => op && p.location === op.station && !p.carriedBy && state.tick >= op.start && state.tick <= op.end);
    const piece = swapped ? textureFor(batch.run.scenario, swapped, { replaced: batch.state.operations[swapped.id]?.replaced }).piece : id;
    return markOf({ recipeCode: batch.run.recipeCode, date: batch.run.date, piece });
  }
  // 頂面跟著工序顏色淡淡染一點（完工綠、加工後藍、素材橘），從上面看還分得出進度。貼圖還在畫或畫不出來時先不換
  function applyMark(mesh, mark, stageColor) {
    const top = mesh.material[2];
    top.color.copy(stageColor).lerp(white, .55);
    if (mesh.userData.markKey === mark.key) return;
    const texture = markTextures.get(mark.key, mark);
    if (!texture) return;
    top.map = texture; top.needsUpdate = true; mesh.userData.markKey = mark.key;
  }

  function syncFixtures() {
    const { config } = shown;
    for (const [id, group] of Object.entries(fixtureMeshes)) if (!config.fixtures[id]) { group.removeFromParent(); delete fixtureMeshes[id]; }
    for (const [id, f] of Object.entries(config.fixtures)) {
      if (!fixtureMeshes[id]) { fixtureMeshes[id] = fixtureTemplate(f.type).clone(true); root.add(fixtureMeshes[id]); }
      fixtureMeshes[id].position.set(f.x, 0, f.z); fixtureMeshes[id].rotation.y = f.yaw;
    }
  }
  syncFixtures();
  // 場景裡的機台與手臂跟著布局：沒有的拿掉，新的裝上，搬過的移到新位置
  function unmount(id) {
    const obj = machineMeshes[id] ?? armMeshes[id];
    for (const part of [obj.group, ...obj.fallback ?? []]) if (part) { part.removeFromParent(); retired.add(part); }
    for (let i = pickTargets.length - 1; i >= 0; i--) if (pickTargets[i].userData.machinePickId === id) pickTargets.splice(i, 1);
    delete machineMeshes[id]; delete armMeshes[id];
  }
  function syncModules() {
    const { config } = shown;
    syncFixtures();
    for (const id of Object.keys(machineMeshes)) if (!config.stations[id]) unmount(id);
    for (const id of Object.keys(armMeshes)) if (!config.armPlacements[id]) unmount(id);
    for (const [id, station] of Object.entries(config.stations)) {
      if (machineMeshes[id]) {
        machineMeshes[id].group.position.set(station.x, 0, station.z); machineMeshes[id].group.rotation.y = station.yaw;
        continue;
      }
      mountStation(id, station, templates[MODEL_FILES[station.type]]);
      if (station.type === 'CNC' && cadTemplate) shellOn(id, cadTemplate);
    }
    for (const id of Object.keys(config.armPlacements)) if (!armMeshes[id]) mountArm(id);
  }

  const spinAxis = new THREE.Vector3(0, 1, 0), spinQuaternion = new THREE.Quaternion(), motionOffset = new THREE.Vector3();
  const processSpanAt = (id, tick) => shown.index.processSpans[id]?.find(span => span.start <= tick && tick < span.end);
  const visibleMachinePart = mesh => {
    let node = mesh;
    for (; node && node !== root; node = node.parent) if (!node.visible) return false;
    return node === root;
  };

  return {
    renderer, root, fog, rig,
    async load(onModels) {
      templates = await loadTemplates();
      for (const template of Object.values(templates)) share(template);
      const { config } = shown;
      lightTrack(templates.track); syncRails(true);
      for (const [id, m] of Object.entries(config.stations)) mountStation(id, m, templates[MODEL_FILES[m.type]]);
      for (const id of Object.keys(config.armPlacements)) mountArm(id);
      for (const [toolId, entry] of Object.entries(dockTools)) {
        const rough = toolId.includes('ROUGH');
        const tool = templates.robot.getObjectByName(rough ? 'ToolRough' : 'ToolProtect').clone(true);
        tool.position.set(entry.seat.x, entry.seat.y, entry.seat.z);
        tool.rotation.y = entry.seat.yaw;
        for (const jaw of tool.children.filter(child => child.name.includes('jaw')))
          jaw.position.z = Math.sign(jaw.position.z) * (.25 + (rough ? .055 : .060) + .04);
        root.add(tool); entry.mesh = tool;
      }
      onModels();
      try {
        const shell = await loadShell();
        share(shell);
        for (const [id, station] of Object.entries(shown.config.stations)) if (station.type === 'CNC') shellOn(id, shell);
        cadTemplate = shell;
        return null;
      } catch (error) { return error; }
    },
    // 先清掉上次拆下、已經離開場景的（取像頁不畫主畫面，只在這裡清）
    show(next) {
      sweep();
      shown = next;
      syncFloor(); syncModules(); syncRails(); syncStages();
    },
    update(state, { view, batch }) {
      const { config } = shown;
      for (const [id, { rotor, baseYaw }] of turntableRotors) {
        let yaw = baseYaw;
        for (const span of shown.index.turntableSpans[id] ?? []) {
          if (state.tick < span.start) break;
          yaw = span.yawStart + span.yawTravel * Math.min(1, (state.tick - span.start) / (span.end - span.start));
        }
        rotor.rotation.y = yaw - baseYaw;
      }
      for (const [id, arm] of Object.entries(state.arms)) {
        const obj = armMeshes[id]; obj.group.position.set(arm.position[0], 0, arm.position[1]);
        const carrying = Object.values(state.pieces).some(p => p.carriedBy === id);
        if (obj.wrist) poseFrontRobot(obj, arm.railYaw, armPose(arm, carrying));
        if (obj.claw) obj.claw.material.color.set(arm.mountedTool?.includes('PROTECT') ? 0xa8e5c7 : 0xe9d9a6);
        if (obj.toolRough) obj.toolRough.visible = Boolean(arm.mountedTool?.includes('ROUGH'));
        if (obj.toolProtect) obj.toolProtect.visible = Boolean(arm.mountedTool?.includes('PROTECT'));
      }
      for (const [id, entry] of Object.entries(dockTools)) if (entry.mesh)
        entry.mesh.visible = view.kind !== 'interior' && !Object.values(state.arms).some(a => a.mountedTool === id);
      for (const [id, m] of Object.entries(state.machines)) {
        const obj = machineMeshes[id];
        poseMachineDoor(obj, m.doorFraction);
        updateMachineLamp(obj.lamps, m.status);
        if (obj.machining) {
          const animation = obj.machining;
          const frame = machiningFrame(state.tick, processSpanAt(id, state.tick), config.stations[id].type, m.status);
          motionOffset.set(...frame.offset);
          for (const part of animation.parts) {
            part.mesh.position.copy(part.position).add(motionOffset);
            part.mesh.quaternion.copy(part.quaternion);
            if (part.spin) {
              spinQuaternion.setFromAxisAngle(spinAxis, frame.phase * 4);
              part.mesh.quaternion.multiply(spinQuaternion);
            }
          }
          const grind = config.stations[id].type === 'GRIND';
          const wire = config.stations[id].type === 'WIRE';
          const edm = config.stations[id].type === 'EDM';
          const cmm = config.stations[id].type === 'CMM';
          const inView = (view.kind === 'interior' && view.target === id) ||
            ((grind || wire || edm || cmm) && view.kind === 'trial' && view.station === id);
          animation.effect.visible = frame.active && inView && (!grind || wheelOnStock(frame.progress)) && (!edm || edmDischarging(frame.progress)) &&
            (!cmm || (frame.progress >= .12 && frame.progress < .88)) &&
            (!wire || animation.contact.z + motionOffset.z >= frontFixture(config.stations[id]).depth - .375);
          if (animation.effect.visible) {
            animation.effect.position.copy(animation.contact).add(motionOffset);
            if (edm) {
              // Show a local discharge at the perimeter of the square copper electrode.
              animation.effect.position.x += .105 * Math.sin(frame.phase * 2);
              animation.effect.position.z += .116;
            }
            animation.ring.material.opacity = .52 + frame.pulse * .24;
            for (const [index, spark] of animation.sparks.entries()) {
              const angle = frame.phase * 3 + index * Math.PI / 4;
              const radius = .09 + (index % 3) * .04;
              spark.position.set(Math.cos(angle) * radius, .04 + .15 * Math.abs(Math.sin(angle * 1.3)), Math.sin(angle) * radius * .7);
              spark.material.opacity = .4 + .55 * Math.abs(Math.sin(angle + frame.phase));
            }
          }
        }
      }
      for (const [id, p] of Object.entries(state.pieces)) {
        const mesh = workpieceMeshes[id];
        if (p.isolated) { mesh.visible = false; continue; }
        mesh.visible = (view.kind !== 'trial' || id === view.piece) &&
          (view.kind !== 'interior' || (p.location === view.target && !p.carriedBy));
        mesh.rotation.y = 0;
        if (p.carriedBy) {
          const obj = armMeshes[p.carriedBy];
          if (obj.wrist) {
            mesh.position.set(gripOffset.forward, gripOffset.height, 0);
            obj.wrist.localToWorld(mesh.position); root.worldToLocal(mesh.position); mesh.rotation.y = armPose(state.arms[p.carriedBy], true).yaw;
          } else { const a = obj.group.position; mesh.position.set(a.x + 1.7, config.railHeightM + 1.5, a.z); }
        } else if (config.stations[p.location]) {
          const s = config.stations[p.location];
          mesh.position.set(...fixturePosition(s));
          mesh.rotation.y = (s.yaw ?? 0) + Math.PI / 2;
        } else if (config.fixtures[p.location]) {
          const f = config.fixtures[p.location]; mesh.position.set(f.x, handoffTopY + .09, f.z); mesh.rotation.y = f.yaw;
        } else { const slot = storeSlot(config.stores[p.location], id); mesh.position.set(slot.x, slot.y, slot.z); mesh.rotation.y = slot.yaw; }
        const cutting = config.stations[p.location]?.type === 'WIRE' && processSpanAt(p.location, state.tick);
        const progress = p.stage >= wireStage ? 1 : cutting ? (state.tick - cutting.start) / (cutting.end - cutting.start) : 0;
        const length = wireSlotLength(progress), kerf = mesh.userData.kerf;
        kerf.visible = length > 0;
        kerf.position.set(.375 - length / 2, .0905, kerfZ);
        kerf.scale.x = length;
        const sinking = config.stations[p.location]?.type === 'EDM' && processSpanAt(p.location, state.tick);
        const burn = p.stage >= edmStage ? 1 : sinking ? edmSurfaceProgress((state.tick - sinking.start) / (sinking.end - sinking.start)) : 0;
        mesh.userData.sinkMark.visible = burn > 0;
        mesh.userData.sinkMark.material.opacity = .72 * burn;
        const [side] = mesh.material;
        side.color.set(p.done ? 0x8bd5ad : p.stage >= 2 ? 0xc2d9ee : 0xc6a982);
        applyMark(mesh, pieceMark(id, p, state, batch), side.color);
      }
    },
    cutaway(view, state) {
      const inside = view.kind === 'interior', selectedId = inside ? view.target : null;
      const areaTargets = new Set(view.kind === 'exterior' ? view.targets : []);
      const selectedPieces = new Set(inside ? Object.entries(state.pieces)
        .filter(([, piece]) => piece.location === selectedId && !piece.carriedBy).map(([id]) => workpieceMeshes[id]) : []);
      // Isolate the machine interior; in exterior feeds, remove machines from other areas.
      for (const child of root.children) {
        if (child.userData.layoutOverlay) continue;
        const machineId = Object.entries(machineMeshes).find(([, obj]) => child === obj.group || obj.fallback?.includes(child))?.[0];
        child.visible = inside
          ? machineId === selectedId || selectedPieces.has(child)
          : view.kind !== 'exterior' || !machineId || areaTargets.has(machineId);
        if (view.kind === 'trial' && machineId && machineId !== view.station) child.visible = false;
      }
      for (const [id, obj] of Object.entries(machineMeshes)) {
        if (obj.group) {
          obj.group.traverse(part => {
            if (part.isMesh) part.visible = !(inside && id === selectedId) || INTERIOR.test(part.name);
          });
        } else if (obj.roof) {
          obj.roof.visible = !(inside && id === selectedId);
          obj.door.visible = !(inside && id === selectedId);
        }
      }
    },
    setScale(next) {
      root.scale.setScalar(next);
      key.shadow.camera.left = -36 * next; key.shadow.camera.right = 36 * next;
      key.shadow.camera.top = 32 * next; key.shadow.camera.bottom = -32 * next;
      key.shadow.camera.updateProjectionMatrix();
    },
    showFog(on) { scene.fog = on ? fog : null; },
    render(camera) { if (retired.size) sweep(); renderer.render(scene, camera); },
    // 模組編輯器與改動動畫用：場景裡這個模組的物件、新模組的外形樣板
    objectOf: id => machineMeshes[id]?.group ?? armMeshes[id]?.group ?? fixtureMeshes[id] ?? railMeshes.get(id),
    templateFor: row => groupOf(row) === 'rail' ? railTemplate(row.shape) : groupOf(row) === 'robot' ? templates.robot :
      groupOf(row) === 'fixture' ? fixtureTemplate(row.type) :
      // 出廠機台（CNC-L01 等）不在場上時（Hermes 或工具腳本建的線用 CNC-ROUGH-01 等代號），改用載入的模型
      machineMeshes[catalog[row.type].source]?.group ?? templates[catalog[row.type].model],
    // 點到哪一台機台：只算看得見、accept(機台代號) 也同意的零件
    pickMachine(raycaster, accept) {
      const targets = pickTargets.filter(mesh => visibleMachinePart(mesh) && accept(mesh.userData.machinePickId));
      return raycaster.intersectObjects(targets, false)[0]?.object.userData.machinePickId;
    },
    // 手臂現在的位置（標籤跟著走）；不是手臂回 undefined
    armPosition: id => armMeshes[id]?.group.position,
    workpiece: id => workpieceMeshes[id],
    // 辨識截圖要的貼圖：hold 等它畫好（失敗是 null），release 之前不淘汰
    marks: {
      hold(mark) { capturing.set(mark.key, (capturing.get(mark.key) ?? 0) + 1); return markTextures.load(mark.key, mark); },
      release(mark) {
        const n = capturing.get(mark.key) - 1;
        if (n) capturing.set(mark.key, n); else { capturing.delete(mark.key); markTextures.sweep(); }
      },
    },
  };
}
