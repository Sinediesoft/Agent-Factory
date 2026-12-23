import {mountWorkspace} from './console/workspace.js';
import {DEV, SERVICES} from './run-mode.js';
import {CAPTURE_PAGE, captureSource, mountCapturePage} from './capture-page.js';
import {renderSceneSummary, renderStations} from './console/overview.js';
import {completedOperations} from './console/progress.js';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { ORDERS, ticksToSeconds } from './config.js';
import { stateAt, PlaybackClock } from './playback.js';
import { machineLampState, machineStatusText, updateMachineLamp } from './machine-status.js';
import { productionStatus } from './production-status.js';
import { monitorAreas, monitorAreaPose, monitorInteriorPose, monitorTarget } from './monitor.js';
import { machiningCycle, machiningFrame, wheelOnStock, edmDischarging, edmSurfaceProgress, wireSlotLength } from './machining-animation.js';

import { frontStation, poseFrontRobot, poseMachineDoor, gripOffset, frontFixture, fixturePosition, stationPoint } from './cnc-front-transfer.js';

import {armPose,toolSeat,storeSlot,robotTrial} from './robot-motion.js';

import { wireLayoutKey, moduleBase, sockets, dockPlacement } from './wire-layout.js';
import { catalog, commitModule, defaultResources, factoryLayoutKey, groupOf, unitLabel } from './factory-layout.js';
import { KINDS, layoutDiff } from './layout-diff.js';
import { createLayoutPreview, kindColors, kindLabels } from './layout-preview.js';
import { discardDraft, draftChanges, editDraft, planKey, restorePlan, runLayout, switchOrder } from './plan-state.js';
import { SHOWCASE_SCRIPTS, createShowcase, planningMessage } from './changeover.js';
import { createPlanApply } from './application/plan-apply.js';
import { createResourceCache } from './scene/resource-cache.js';
import { planTimes } from './hermes-timing.js';
import { planId } from './plan-options.js';
import { mountShowcasePanel } from './showcase-panel.js';
import { createModuleEditor } from './module-editor.js';
import { fixtureModel, handoffTopY } from './fixture-model.js';
import { mapGuides, railModel } from './rail-model.js';
import { armColor, createRailMap, lightTrack, makeFactoryFloor } from './factory-display.js';
import { mountHermesPanel } from './hermes-panel.js';
import { runTool } from './agent-tools.js';
import { mountOptionTable } from './option-table.js';
import { mountResourcePanel } from './resource-panel.js';
import { createControl, tabHolder } from './control.js';
import { FINAL, LIVE, createProductionDriver, productionClient } from './production-driver.js';
import { createRemoteProduction } from './remote-production.js';
import { operationsOf, routingOf } from './production-run.js';
import { mountWorkOrderPanel } from './work-order-panel.js';
import { PRESETS, missingTargets, presetScenario, textureFor } from './scenario-readings.js';
import { prepareZXingModule, writeBarcode } from 'zxing-wasm/writer';
import zxingWriterWasm from 'zxing-wasm/writer/zxing_writer.wasm?url';
import { MARK, dataMatrixSymbol, drawMark, markFootprint, markOf } from './workpiece-marking.js';
import { createCaptureRig, visionReader } from './vision-capture.js';
import { mountVisionPip, overlayModel } from './vision-overlay.js';
import { mountProductionBar } from './production-bar.js';
import { mountStopPanel } from './stop-panel.js';
import { drawGantt, ganttCounts, ganttModel, moveGantt } from './gantt.js';
import { batchTrace, latencySummary, latestRecognition, mountProductionBoard, orderSummary, viewSignature } from './production-board.js';
import { createPaintLog } from './paint-log.js';

const $ = id => document.getElementById(id);
const playbackGauge=$('playback-gauge'), gaugeValue=$('gauge-value');
function paintRange(input) {
  const span=input.max-input.min;
  const percent=span>0?(input.value-input.min)*100/span:0;
  input.style.setProperty('--fill',percent+'%');
}
document.addEventListener('input',event=>{
  if(event.target.matches('input[type="range"]')) paintRange(event.target);
});
const runText={ready:'排程就緒',running:'模擬回放中',paused:'回放已暫停',blocked:'布局尚未接軌',draft:'草稿未套用 · 套用後才能回放',complete:'回放完成',
  'batch-running':'正式生產中','batch-stopped':'停線中','batch-completed':'批次完成 · 回看','batch-terminated':'批次已終止 · 回看'};
const armStatusText={offline:'未接軌',idle:'待機',accepted:'已接單',executing:'執行中',travel:'行進中',branch:'進出支軌',turntable:'轉盤定位',action:'取放料',tool:'換爪',wait:'等候'};
let workspace=null;
const modelUrl = name => `${import.meta.env.BASE_URL}models/${name}.glb`;
function indexRun(run) {
  const processSpans=Object.fromEntries(Object.keys(run.config.stations).map(id=>
    [id,run.spans.filter(span=>span.category==='process'&&span.station===id)]));
  const rotors=run.config.railNetwork?run.config.layoutRails.filter(r=>r.rotor).map(r=>r.id):run.config.branchOrder;
  const turntableSpans=Object.fromEntries(rotors.map(id=>
    [id,run.spans.filter(span=>span.category==='turntable'&&span.resources.includes('turntable:'+id))]));
  const armTrials=Object.fromEntries(Object.keys(run.config.armStart).map(id=>[id,robotTrial(run,id)]));
  return {processSpans,turntableSpans,armTrials};
}
function readLayout(key){try{return localStorage.getItem(key);}catch{return null;}}
// 草稿與正式布局（plan-state.js）。live 是正式布局的時刻表：回放、甘特圖與完工時間都讀它。
// 場景畫的是草稿：layout、config、sim 跟著草稿。草稿有未套用的改動時 sim 是草稿試算，回放鎖住。
let plan=restorePlan(readLayout(planKey),{legacyLayout:readLayout(factoryLayoutKey),oldWire:readLayout(wireLayoutKey)});
// 存檔失敗（容量滿、被禁止）時畫面要說「只存在記憶體」並能重試，不能假裝存好了（CR-07）
let saveError=null;
function savePlan(){
  try{localStorage.setItem(planKey,JSON.stringify(plan));saveError=null;}
  catch(error){saveError=error.name||error.message;}
  const box=$('save-warning');box.hidden=!saveError;
  if(saveError)$('save-warning-text').textContent=`草稿與正式布局只存在記憶體：瀏覽器存檔失敗（${saveError}），重新整理會遺失。`;
  return !saveError;
}
savePlan();
$('save-retry').addEventListener('click',savePlan);
let live=runLayout(plan.applied.layout,plan.applied.orderId,plan.applied.resources);
// 訂單選單選的是草稿要規劃的訂單；正式布局要等套用才換訂單（P2-8）
const orderSelect=$('order-select');
orderSelect.replaceChildren(...Object.values(ORDERS).map(o=>new Option(`${o.id} ${o.recipe.title} · ${o.quantity} 件 · 交期 ${o.dueMinutes} 分`,o.id)));
orderSelect.value=plan.draft.orderId;
let layout,config,sim,preview,changes,applyProblems=[];
// 正式批次（P3-3）：驅動端擁有批次的時鐘與關卡，3D 在生產與停線時改播批次快照（CR-08）。靜態版沒有生產服務，是 null。
// 取像頁（P7-2）只讀伺服器送來的批次，不連 API
// 控制權（P7-3）：同時只有一個分頁能寫入，其他分頁唯讀。
// 私有服務由伺服器推進，每個分頁都只跟隨畫面，換人只影響按鈕；開發版由握有控制權的分頁推進，換人時重新載入來換角色
const control=SERVICES&&!CAPTURE_PAGE?createControl({holder:await tabHolder()}):null;
if(control)await control.start();
const LOCAL_DRIVER=CAPTURE_PAGE||(DEV&&control?.held);
if(DEV)control?.subscribe(({flipped})=>{if(flipped)location.reload();});
else control?.subscribe(()=>{productionBar?.render();stopPanel?.render();updateDraftBar();});
const productionApi=!SERVICES?null:CAPTURE_PAGE?captureSource:productionClient({fetch:control.fetch});
// 讀值從辨識相機截圖讀出來（P4-3）：captureGate 拍、Vision 服務讀；批次開起來時綁相機並試拍（D7）
const production=!productionApi?null:!LOCAL_DRIVER?createRemoteProduction({api:productionApi,control,onChange:()=>syncProduction()})
  :createProductionDriver({api:productionApi,onChange:()=>syncProduction(),
    reader:visionReader({capture:request=>captureGate(request),fetch:control?.fetch}),prepare:run=>bindCaptureRig(run)});
let sceneBatch=null; // 3D 正在播的批次代號；null 時播草稿試算或正式布局的預排
let productionBar=null,visionPip=null,workOrderPanel=null;
let editMode=false;
// 批次不存時刻表（D4）：用快照的布局重跑，第 2 版起帶那一版累計的隔離（P3-6）。
// 程式改過、算出的工序跟批次不同時，畫面註明以紀錄為準
// 重跑的結果放快取（P8-1C）：使用中的版本不淘汰，閒置的操作頁留 4 份、取像頁換批後不留，沒命中再從快照重跑
let viewedRun=null; // 回看的舊批（看板與甘特圖），null 是目前批次
let ganttRevision=null; // 甘特圖切回看的舊版（{ run, revision }），null 是生效中的版本
// 使用中的版本：目前批次的生效版與初版（辨識相機綁初版的布局）、回看的批次、甘特圖正在看的舊版
function batchRunsInUse(){
  const keys=new Set(),current=production?.batch;
  if(current)keys.add(`${current.run.id}:${current.state.revision}`).add(`${current.run.id}:1`);
  if(viewedRun)keys.add(`${viewedRun.run.id}:${viewedRun.state.revision}`);
  if(ganttRevision)keys.add(`${ganttRevision.run}:${ganttRevision.revision}`);
  return keys;
}
const batchRuns=createResourceCache({limit:CAPTURE_PAGE?0:4,pinned:key=>batchRunsInUse().has(key),build(key,{run,revision}){
  const r=run.revisions.find(x=>x.revision===revision);
  const out=runLayout(run.layout,run.orderId,run.resources,{routing:routingOf(run),isolate:r.isolate??[]});
  const same=Boolean(out.run.stats)&&JSON.stringify(operationsOf(out.run))===JSON.stringify(r.operations);
  return {...out,recomputed:!same};
}});
function batchRun(run,revision){return batchRuns.get(`${run.id}:${revision}`,{run,revision});}
const liveRevision=()=>production.batch.state.revision;
// 生產與停線時一定播批次；完成或終止後回看，草稿有改動或在編輯時改看草稿
function sceneSource(){
  const batch=production?.batch,status=batch?.state.status;
  if(!batch?.run.layout)return null;
  return LIVE.has(status)||(FINAL.has(status)&&!changes.length&&!editMode)?batch.run.id:null;
}
function showDraft(){
  layout=plan.draft.layout;changes=draftChanges(plan);
  sceneBatch=sceneSource();
  if(sceneBatch){preview=batchRun(production.batch.run,liveRevision());layout=production.batch.run.layout;}
  else preview=changes.length?runLayout(layout,plan.draft.orderId,plan.draft.resources):live;
  ({config}=preview);sim=preview.run;
}
// CR-08：跳時、重設、試播都先問這裡。3D 在播批次時，預覽時鐘與試播都不能動（批次的回看走驅動端）
const previewLocked=()=>Boolean(sceneBatch);
const sceneTick=()=>sceneBatch?production.clock.tick:playback.tick;
const sceneState=(tick=sceneTick())=>stateAt(sim,tick,sceneBatch?production.gates(tick):null);
showDraft();
let {processSpans,turntableSpans,armTrials}=indexRun(sim);
let playback=new PlaybackClock(sim.durationTicks);
let orderColors=productionStatus(sim,stateAt(sim,0)).colors;
let moduleEditor=null, optionTable=null, modelsReady=false, cncShellReady=false, showcase=null, showcasePanel=null, hermes=null;
const processSpanAt=(id,tick)=>processSpans[id]?.find(span=>span.start<=tick&&tick<span.end);
const processCycleAt=(id,tick)=>machiningCycle(processSpans[id]||[],tick);
let demoStopTick=null;
let trialMachiningWindow = null;
const format = tick => {
  const seconds = Math.floor(ticksToSeconds(tick));
  const hours = Math.floor(seconds / 3600), minutes = Math.floor(seconds % 3600 / 60);
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
};
function updateRunSummary() {
  $('scene-machine-count').textContent=Object.keys(config.stations).length+' 台設備';
  const arms=Object.keys(config.armPlacements);
  $('arm-count').textContent=arms.length+' 支手臂';
  $('rail-count').textContent=config.layoutRails.length+' 組軌道';
  $('map-key').replaceChildren(...arms.map(id=>{
    const badge=document.createElement('span'),dot=document.createElement('i');
    dot.className=id.toLowerCase();dot.style.backgroundColor=armColor(id);
    badge.append(dot,id);return badge;
  }));
  const {recipe,order}=live.config,{stats}=live.run;
  // 工單跟著正式布局：換單套用後，看板、甘特圖與這裡一起換成新訂單
  $('work-order-id').textContent=recipe.id;$('order-title').textContent=recipe.title;$('order-version').textContent='v'+recipe.version;
  $('order-code').textContent=recipe.id;$('order-id').textContent=order.id;
  $('order-quantity').textContent=recipe.quantity+' 件';$('order-due').textContent=order.dueMinutes==null?'未訂':order.dueMinutes+' 分鐘';
  renderSceneSummary(config,sim,sceneBatch?'批次 '+sceneBatch:changes.length?'草稿 r'+plan.draft.revision+' · '+config.order.id:'正式布局 · '+config.order.id);
  $('completion-time').textContent=stats ? stats.completedAtMinutes.toFixed(2)+' 分鐘' : '等待接軌';
  $('net-process-time').textContent=stats ? stats.netProcessMinutes+' 分鐘' : '—';
  // 時間軸的終點跟著 3D 播的時刻表（批次改排後是生效中的版本），跟 seek 的上限一致
  $('time-end').textContent=sim.stats ? format(sim.durationTicks) : '—';
  $('seek').max=String(sim.durationTicks);
  $('route-list').innerHTML = recipe.route.map((s, i) => `<li data-n="${i + 1}"><b>${s.machines.join(' / ') || '等候機台接軌'}</b>${s.labels.join(' → ')} · ${s.seconds.reduce((a,b)=>a+b,0)/60} 分鐘</li>`).join('');
}
updateRunSummary();

const canvas = $('scene');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0d1927);
const factoryFog = new THREE.Fog(scene.background, 67, 148);
scene.fog = factoryFog;
const modelRoot = new THREE.Group(); scene.add(modelRoot);
const scaleInput=$('model-scale'),scaleOutput=$('model-scale-value');
let savedScale=0;
try{savedScale=Number(localStorage.getItem('agentFactoryModelScalePercent'));}catch{}
let modelScale=(savedScale>=70&&savedScale<=200?savedScale:110)/100;
scaleInput.value=String(Math.round(modelScale*100));
paintRange(scaleInput);
scaleOutput.value=`${Math.round(modelScale*100)}%`;
modelRoot.scale.setScalar(modelScale);
const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 250);
camera.position.set(25, 30, 29);
const controls = new OrbitControls(camera, canvas);
controls.target.set(-1, 0, 0);
controls.enableDamping = true;
controls.maxPolarAngle = Math.PI / 2.06;
controls.minDistance = 6; controls.maxDistance = 150;
controls.update();
const overviewCenter=new THREE.Vector3();
let autoOverview=true;
controls.addEventListener('start',()=>{autoOverview=false;});
function frameOverview() {
  const units=[...Object.values(config.stations),...Object.values(config.stores),...Object.values(config.service),
    ...config.layoutRails.flatMap(r=>r.ports.map(({p})=>({x:p[0],z:p[1]}))),
    ...Object.values(config.armPlacements).map(a=>({x:a.position[0],z:a.position[1]}))];
  const xs=units.map(u=>u.x), zs=units.map(u=>u.z);
  overviewCenter.set((Math.min(...xs)+Math.max(...xs))/2,2,(Math.min(...zs)+Math.max(...zs))/2);
  const direction=(camera.aspect<1.25?new THREE.Vector3(.30,.92,.70):new THREE.Vector3(-.46,.57,1)).normalize();
  const right=new THREE.Vector3(0,1,0).cross(direction).normalize();
  const up=direction.clone().cross(right);
  const tan=Math.tan(camera.fov*Math.PI/360), tanX=tan*camera.aspect*.93, tanY=tan*.88;
  let left=Infinity,rightEdge=-Infinity,bottom=Infinity,top=-Infinity;
  for(const unit of units) for(const x of [-2.3,2.3]) for(const z of [-2.3,2.3]) for(const y of [0,5.3]) {
    const delta=new THREE.Vector3(unit.x+x,y,unit.z+z).sub(overviewCenter);
    const depth=delta.dot(direction), horizontal=delta.dot(right), vertical=delta.dot(up);
    left=Math.min(left,horizontal-depth*tanX);rightEdge=Math.max(rightEdge,horizontal+depth*tanX);
    bottom=Math.min(bottom,vertical-depth*tanY);top=Math.max(top,vertical+depth*tanY);
  }
  // Center the perspective frustum on the machinery, including its labels and near-side stores.
  overviewCenter.addScaledVector(right,(rightEdge+left)/2).addScaledVector(up,(top+bottom)/2);
  const distance=modelScale*Math.max((rightEdge-left)/(2*tanX),(top-bottom)/(2*tanY));
  controls.target.copy(overviewCenter).multiplyScalar(modelScale);
  camera.position.copy(controls.target).addScaledVector(direction,distance);
  controls.maxDistance=Math.max(150,distance*1.2);
  camera.far=Math.max(250,distance+80*modelScale);camera.updateProjectionMatrix();
  factoryFog.near=Math.max(65,distance);factoryFog.far=Math.max(146,distance+80*modelScale);
  controls.update();
}
let monitorMode=false;
let shellTrialView=false;
let armTrial=null;
let trialPieceId=null;
let monitorView='outside';
const monitorButton=$('monitor-mode-btn'),monitorInsideModeButton=$('monitor-inside-mode-btn'),monitorControls=$('monitor-controls');
const monitorZoneSelect=$('monitor-zone'),monitorTargetSelect=$('monitor-target');
const monitorInsideButton=$('monitor-inside'),monitorOutsideButton=$('monitor-outside');
const monitorDemoButton=$('monitor-demo-btn');
const monitorSizeInput=$('monitor-size'),monitorSizeOutput=$('monitor-size-value');
const sceneWrap=$('scene-wrap'),sceneScaleControl=$('scene-scale-control');
let monitorAreaList=monitorAreas(config);
for(const area of monitorAreaList)monitorZoneSelect.add(new Option(area.label,area.id));
function fillMonitorTargets(){
  const area=monitorAreaList.find(item=>item.id===monitorZoneSelect.value);
  monitorTargetSelect.replaceChildren();
  for(const id of area.targets)monitorTargetSelect.add(new Option(monitorTarget(id,config).label,id));
  if(!area.targets.some(id=>config.stations[id]))monitorView='outside';
  syncMonitorViewControls();
  if(monitorMode)setMonitorCamera();
}
function syncMonitorViewControls(){
  monitorInsideModeButton.disabled=!Object.keys(config.stations).length;
  monitorInsideButton.disabled=!monitorAreaList.find(area=>area.id===monitorZoneSelect.value)
    .targets.some(id=>config.stations[id]);
  monitorInsideButton.classList.toggle('active',monitorView==='inside');
  monitorOutsideButton.classList.toggle('active',monitorView==='outside');
  monitorInsideButton.setAttribute('aria-pressed',String(monitorView==='inside'));
  monitorOutsideButton.setAttribute('aria-pressed',String(monitorView==='outside'));
  $('monitor-target-control').hidden=monitorView==='outside';
  monitorDemoButton.hidden=monitorView==='outside';
}
fillMonitorTargets();
let savedMonitorSize=0;
try{savedMonitorSize=Number(localStorage.getItem('agentFactoryMonitorSizePercent'));}catch{}
let monitorSize=(savedMonitorSize>=65&&savedMonitorSize<=100?savedMonitorSize:85);
monitorSizeInput.value=String(monitorSize);
paintRange(monitorSizeInput);
monitorSizeOutput.value=`${monitorSize}%`;
sceneWrap.style.setProperty('--monitor-width',`${monitorSize}%`);
function setMonitorCamera(){
  const id=monitorTargetSelect.value;
  const area=monitorAreaList.find(item=>item.id===monitorZoneSelect.value);
  const pose=monitorView==='inside'?monitorInteriorPose(id,modelScale,config)
    :monitorAreaPose(area.id,modelScale,config);
  camera.fov=pose.fov;
  camera.updateProjectionMatrix();
  camera.position.set(...pose.position);
  controls.target.set(...pose.target);
  camera.lookAt(...pose.target);
  $('monitor-feed-name').textContent=monitorView==='inside'?`${id} · 機內全景`:`${area.label} · 全景`;
  document.querySelector('.scene-overlay span:first-child').textContent=monitorOverlayText();
  applyMonitorCutaway();
  if(monitorMode)setFocusButton(monitorView==='inside'?monitorInsideModeButton:monitorButton);
  updatePanel(sceneState());
}
function monitorOverlayText(){
  return monitorView==='outside'
    ?'模擬機外監視 · 點擊機台物件看機內 · 非實際攝影機'
    :'模擬監視畫面 · 非實際攝影機';
}
function applyMonitorCutaway(){
  const inside=monitorMode&&monitorView==='inside';
  const selectedId=monitorTargetSelect.value;
  const areaTargets=new Set(monitorAreaList.find(area=>area.id===monitorZoneSelect.value).targets);
  const selectedPieces=new Set(Object.entries(sceneState().pieces)
    .filter(([,piece])=>piece.location===selectedId&&!piece.carriedBy).map(([id])=>workpieceMeshes[id]));
  // Isolate the machine interior; in exterior feeds, remove machines from other areas.
  for(const child of modelRoot.children){
    if(child.userData.layoutOverlay) continue;
    const machineId=Object.entries(machineMeshes).find(([,obj])=>child===obj.group||obj.fallback?.includes(child))?.[0];
    child.visible=inside
      ?machineId===selectedId||selectedPieces.has(child)
      :!monitorMode||!machineId||areaTargets.has(machineId);
    if (shellTrialView && machineId && machineId !== shellStationId) child.visible = false;
  }
  for(const [id,obj] of Object.entries(machineMeshes)){
    if(obj.group){
      const interiorNames=/^(cross-slide|table-t-slot|work-fixture|spindle-housing|spindle-chuck|cutting-tool|grinder-bed|grinder-column|magnetic-chuck|chuck-line.*|wheel-spindle|grinding-wheel|wheel-center|wheel-index|wheel-guard|coolant-nozzle|coolant-line|dielectric-tank|dielectric-basin|tank-rim|wire-guide-.*|wire-bed-.*|lower-wire-head|upper-wire-head|wire-filament|fixture-block|ram-sleeve.*|z-ram|electrode-holder|electrode|cmm-(?!depth-enclosure).*|probe-.*|machining-.*)$/;
      obj.group.traverse(part=>{
        if(part.isMesh)part.visible=!(inside&&id===selectedId)||interiorNames.test(part.name);
      });
    }else if(obj.roof){
      obj.roof.visible=!(inside&&id===selectedId);
      obj.door.visible=!(inside&&id===selectedId);
    }
  }
  moduleEditor?.refresh();
}
function setFocusButton(button){
  for (const item of document.querySelectorAll('.scene-focus button:not(#edit-mode-btn)')) {
    item.classList.toggle('active',item===button);
    item.setAttribute('aria-pressed',String(item===button));
  }
  controls.enabled=button===globalButton;
}
// 全局檢視：只有這個開關按下時才能拖動、縮放視角。沒按下時固定在機外或機內機位，由監視的下拉選單決定。
const globalButton=$('global-view-btn');
function enterGlobalView(){
  moduleEditor?.cancel();
  demoStopTick=null;
  shellTrialView=false;armTrial=null;
  monitorMode=false;
  applyMonitorCutaway();
  camera.fov=45;camera.updateProjectionMatrix();
  monitorControls.hidden=true;$('monitor-feed-badge').hidden=true;sceneScaleControl.hidden=false;
  sceneWrap.classList.remove('monitor-view');
  document.querySelector('.scene-overlay span:first-child').textContent='Blender 3D · 點擊機台物件看機內 · 拖曳旋轉 · 滾輪縮放';
  autoOverview=true;setFocusButton(globalButton);resize();frameOverview();
}
globalButton.addEventListener('click',()=>{
  if(globalButton.getAttribute('aria-pressed')==='true')openMonitor(monitorView);else enterGlobalView();
});
function openMonitor(view){
  if(view==='inside'&&!Object.keys(config.stations).length)return;
  moduleEditor?.cancel();
  if(armTrial || shellTrialView || view!==monitorView)demoStopTick=null;
  armTrial=null;
  shellTrialView=false;
  monitorView=view;
  if(view==='inside'&&!monitorAreaList.find(area=>area.id===monitorZoneSelect.value).targets.some(id=>config.stations[id])){
    monitorZoneSelect.value=monitorAreaList.find(area=>area.targets.some(id=>config.stations[id])).id;
    fillMonitorTargets();
  }
  syncMonitorViewControls();
  monitorMode=true;
  canvas.style.cursor='';
  monitorControls.hidden=false;$('monitor-feed-badge').hidden=false;sceneScaleControl.hidden=true;
  sceneWrap.classList.add('monitor-view');controls.enabled=false;
  document.querySelector('.scene-overlay span:first-child').textContent=monitorOverlayText();
  setMonitorCamera();resize();
  updatePanel(sceneState());
}
function openMachineInterior(id){
  const station=config.stations[id];
  if(!station)return;
  demoStopTick=null;
  monitorMode=false;
  monitorZoneSelect.value=station.zone;
  fillMonitorTargets();
  monitorTargetSelect.value=id;
  openMonitor('inside');
}
monitorButton.addEventListener('click',()=>openMonitor('outside'));
monitorInsideModeButton.addEventListener('click',()=>openMonitor('inside'));
monitorZoneSelect.addEventListener('change',()=>{demoStopTick=null;fillMonitorTargets();});
monitorTargetSelect.addEventListener('change',()=>{demoStopTick=null;setMonitorCamera();});
monitorInsideButton.addEventListener('click',()=>{if(monitorInsideButton.disabled)return;monitorView='inside';syncMonitorViewControls();setMonitorCamera();});
monitorOutsideButton.addEventListener('click',()=>{demoStopTick=null;monitorView='outside';syncMonitorViewControls();setMonitorCamera();});
monitorDemoButton.addEventListener('click',()=>{
  if(previewLocked())return;
  const id=monitorTargetSelect.value;
  const cycle=processCycleAt(id,playback.tick)||processCycleAt(id,processSpans[id]?.[0]?.start);
  if(!cycle)return;
  playback.rate=60;$('speed-select').value='60';
  playback.seek(playback.tick>=cycle.start&&playback.tick<cycle.end?playback.tick:cycle.start);
  demoStopTick=cycle.end;
  playback.play();
  updatePanel(sceneState());
});
monitorSizeInput.addEventListener('input',()=>{
  monitorSize=Number(monitorSizeInput.value);
  monitorSizeOutput.value=`${monitorSize}%`;
  sceneWrap.style.setProperty('--monitor-width',`${monitorSize}%`);
  try{localStorage.setItem('agentFactoryMonitorSizePercent',String(monitorSize));}catch{}
});
scaleInput.addEventListener('input',()=>{
  const nextScale=Number(scaleInput.value)/100;
  if(shellTrialView||moduleEditor?.editing){
    const ratio=nextScale/modelScale;
    camera.position.multiplyScalar(ratio);controls.target.multiplyScalar(ratio);
  }else if(!monitorMode){
    autoOverview=false;
    const shift=overviewCenter.clone().multiplyScalar(nextScale-modelScale);
    camera.position.add(shift);controls.target.add(shift);
  }
  modelScale=nextScale;modelRoot.scale.setScalar(modelScale);
  if(monitorMode)setMonitorCamera();
  scaleOutput.value=`${Math.round(modelScale*100)}%`;
  key.shadow.camera.left=-36*modelScale;key.shadow.camera.right=36*modelScale;
  key.shadow.camera.top=32*modelScale;key.shadow.camera.bottom=-32*modelScale;
  key.shadow.camera.updateProjectionMatrix();
  if(moduleEditor?.editing) moduleEditor.reframe();else controls.update();
  try{localStorage.setItem('agentFactoryModelScalePercent',String(Math.round(modelScale*100)));}catch{}
});
scene.add(new THREE.HemisphereLight(0xe4eff6, 0x77828a, 1.65));
const key = new THREE.DirectionalLight(0xfff2dd, 2.15); key.position.set(-16, 30, 12);
key.castShadow=true;key.shadow.mapSize.set(2048,2048);key.shadow.camera.left=-36*modelScale;key.shadow.camera.right=36*modelScale;
key.shadow.camera.top=32*modelScale;key.shadow.camera.bottom=-32*modelScale;key.shadow.camera.far=90;scene.add(key);
const fill = new THREE.DirectionalLight(0xb2d1e3, 1.25); fill.position.set(25, 18, -18); scene.add(fill);
// 地板跟著草稿的場地大小重畫
let floorMesh=null;
function syncFloor(){
  const {floor}=plan.draft.resources;
  if(floorMesh?.userData.width===floor.width&&floorMesh.userData.depth===floor.depth)return;
  if(floorMesh){floorMesh.removeFromParent();floorMesh.material.map.dispose();floorMesh.material.dispose();floorMesh.geometry.dispose();}
  floorMesh=makeFactoryFloor(renderer,floor);floorMesh.userData={width:floor.width,depth:floor.depth};modelRoot.add(floorMesh);
}
syncFloor();
const railMeshes=new Map(),railTemplates=new Map(),turntableRotors=new Map();
let templates=null,cadTemplate=null;
let drawRailMap=createRailMap($('rail-map'),mapGuides(config.layoutRails));
function railTemplate(shape){
  if(!railTemplates.has(shape))railTemplates.set(shape,railModel(shape,templates?.track));
  return railTemplates.get(shape);
}
function syncRails(reload=false){
  if(reload){
    for(const group of railMeshes.values()){
      group.removeFromParent();
      group.traverse(n=>{if(n.isInstancedMesh)n.dispose();});
    }
    railMeshes.clear();railTemplates.clear();
  }
  turntableRotors.clear();
  for(const [id,group] of railMeshes)if(!layout.modules.some(r=>r.id===id)){group.removeFromParent();railMeshes.delete(id);}
  for(const row of layout.modules.filter(row=>groupOf(row)==='rail')){
    let group=railMeshes.get(row.id);
    if(!group){
      group=railTemplate(row.shape).clone(true);modelRoot.add(group);railMeshes.set(row.id,group);
    }
    group.position.set(row.pose.x,0,row.pose.z);group.rotation.y=row.pose.turn*Math.PI/2;
    const rotor=group.getObjectByName('module-rotor');
    if(rotor)turntableRotors.set(config.railNetwork?row.id:row.id.slice(4),{rotor,baseYaw:group.rotation.y});
  }
}
syncRails();
function box(w,h,d,color,x,y,z,metalness=0.12) {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(w,h,d),new THREE.MeshStandardMaterial({color,metalness,roughness:.65}));
  mesh.position.set(x,y,z); modelRoot.add(mesh); return mesh;
}
const machineMeshes={};
const machinePickTargets=[];
function registerMachinePick(mesh,id){
  mesh.userData.machinePickId=id;
  machinePickTargets.push(mesh);
}
function makeFallbackLamp(x,z){
  const group=new THREE.Group();group.position.set(x,3.03,z);
  for(const [name,height] of [['green',.13],['orange',.34],['red',.55]]){
    const lens=new THREE.Mesh(new THREE.CylinderGeometry(.21,.21,.19,20),
      new THREE.MeshStandardMaterial({color:0x45535c,emissive:0x000000,roughness:.25}));
    lens.name=`Status${name[0].toUpperCase()}${name.slice(1)}`;lens.position.y=height;group.add(lens);
  }
  modelRoot.add(group);
  return {group,lamps:Object.fromEntries(['red','orange','green'].map(name=>[name,group.getObjectByName(`Status${name[0].toUpperCase()}${name.slice(1)}`)]))};
}
for(const [id,m] of Object.entries(config.stations)) {
  const body=box(m.type==='CNC'?3.5:3.8,2.7,m.type==='CNC'?3:3.3,0x3a596b,m.x,1.35,m.z);
  const roof=box(2.5,.18,2.1,m.type==='CNC'?0x2a8db2:0x5d849b,m.x,2.78,m.z);
  const door=box(2.6,1.45,.18,0x88c8d8,m.x,.95,m.z+1.55,.35);
  machineMeshes[id]={door,roof,fallback:[body,roof,door]};
  const status=makeFallbackLamp(m.x+1.35,m.z-.6);
  machineMeshes[id].lamps=status.lamps;
  machineMeshes[id].fallback.push(status.group);
  for(const part of machineMeshes[id].fallback){
    const [x,z]=stationPoint(m,part.position.x-m.x,part.position.z-m.z);
    part.position.x=x;part.position.z=z;part.rotation.y=m.yaw??0;
  }
  for(const mesh of [body,roof,door,...Object.values(status.lamps)])registerMachinePick(mesh,id);
}
for(const [id,s] of Object.entries(config.stores)) {
  box(3.8,.6,2.4,id==='RAW'?0x4e819b:id==='FG'?0x41795f:0x796b9f,s.x,.3,s.z);
  box(3.9,.12,2.5,0x6a8799,s.x,.68,s.z);
  box(3.9,.45,.86,0x6a8799,s.x,.965,s.z+.52);
}
const dockTools={};
// 固定換爪站 T1、T2 的夾爪。換爪架的夾爪畫在架子模型上（fixture-model.js）
for (const tool of config.tools.filter(t=>['T1','T2'].includes(t.dock))) {
    const seat=toolSeat(config,tool.dock,tool.kind);
    const x=seat.x+.12*Math.cos(seat.yaw), z=seat.z-.12*Math.sin(seat.yaw);
    box(.46,.20,.46,0x394651,x,.10,z);
    box(.16,.80,.16,0x697985,x,.60,z);
    const cradle=box(.24,.12,.35,0x434e57,x,seat.y-.20,z);
    cradle.rotation.y=seat.yaw;
    dockTools[tool.id]={seat};
}
const armMeshes={},fixtureMeshes={},fixtureTemplates={};
const fixtureTemplate=type=>fixtureTemplates[type]??=fixtureModel(type);
for(const id of Object.keys(config.armPlacements)) {
  const color=armColor(id);
  const group=new THREE.Group(); modelRoot.add(group);
  const mat=new THREE.MeshStandardMaterial({color,metalness:.65,roughness:.3});
  const base=new THREE.Mesh(new THREE.CylinderGeometry(.55,.7,.4,16),mat);base.position.y=config.railHeightM+.2;group.add(base);
  const column=new THREE.Mesh(new THREE.CylinderGeometry(.16,.2,2.1,12),mat);column.position.y=config.railHeightM+1.3;group.add(column);
  const boom=new THREE.Mesh(new THREE.BoxGeometry(1.75,.22,.24),mat);boom.position.set(.85,config.railHeightM+2.3,0);group.add(boom);
  const claw=new THREE.Mesh(new THREE.BoxGeometry(.5,.5,.5),new THREE.MeshStandardMaterial({color:0xddebf3,metalness:.7,roughness:.25}));claw.position.set(1.7,config.railHeightM+1.97,0);group.add(claw);
  armMeshes[id]={group,claw};
}
const gltfLoader=new GLTFLoader();
const loadModel=url=>new Promise((resolve,reject)=>gltfLoader.load(url,resolve,undefined,reject));
let shellStationId = frontStation;
const trialPicker = $('cnc-trial-station');
function fillTrialPicker(selected) {
  trialPicker.replaceChildren();
  for(const [id,station] of Object.entries(config.stations)){
    if(frontFixture(station) && processSpans[id]?.length) trialPicker.add(new Option(id,id));
  }
  for(const [id,trial] of Object.entries(armTrials)){
    if(trial) trialPicker.add(new Option(id+' 機械手臂',id));
  }
  if([...trialPicker.options].some(o=>o.value===selected))trialPicker.value=selected;
}
function syncPlaybackControls(editing=Boolean(moduleEditor?.editing)) {
  // 播批次時：生產與停線鎖住時間軸（倍率可調），回看可以拖；試播一律停用（CR-08）
  const locked=editing||!sim.stats||(sceneBatch?production.locked():changes.length>0);
  for(const id of ['play-btn','reset-btn','seek']) $(id).disabled=locked;
  // 生產中改倍率是控制命令，唯讀分頁不能改
  $('speed-select').disabled=editing||!sim.stats||(sceneBatch?production.locked()&&Boolean(production.readOnly):changes.length>0);
  for(const id of ['monitor-demo-btn','cnc-trial-station']) $(id).disabled=locked||previewLocked();
  const needsShell=config.stations[trialPicker.value]?.type==='CNC';
  $('cnc-shell-demo').disabled=locked||previewLocked()||!modelsReady||(needsShell&&!cncShellReady);
  $('cnc-shell-demo').textContent=armTrials[trialPicker.value]?'手臂試播':'上下料試播';
}
fillTrialPicker(shellStationId);
trialPicker.addEventListener('change',()=>syncPlaybackControls());
syncPlaybackControls();

function installCadShell(group, template, machine, id) {
  const shell = template.clone(true);
  shell.name = 'CadShell';
  shell.traverse(part => {
    if (!part.isMesh) return;
    part.castShadow = !part.material.transparent;
    part.receiveShadow = true;
    part.material.shadowSide = THREE.BackSide;
    if (part.material.transparent) part.material.depthWrite = false;
  });
  if (shell.getObjectByName('CNC-L01-enclosure')) {
    // Earlier exports contain only the fixed enclosure. Keep the Blender doors and controls.
    const fixed = /^(rear-enclosure|roof|left-side|right-side|front-header|front-sill|interior-black|side-vent-\d+)$/;
    for (const part of [...group.getObjectByName('MachineRoot').children]) {
      if (fixed.test(part.name)) part.removeFromParent();
    }
  } else {
    installRobodrillExterior(group, shell, machine);
  }
  group.add(shell);
  shell.traverse(part=>{if(part.isMesh)registerMachinePick(part,id);});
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
  const lenses = hasStack ? lamps : {beacon: shell.getObjectByName('BeaconLens')};
  if (!door || !doorPanel || Object.values(lenses).some(mesh => !mesh?.isMesh)) {
    throw new Error('Incomplete CNC exterior');
  }
  // STEP paint can also be shared by the emergency stop and lettering.
  for (const mesh of Object.values(lenses)) mesh.material = mesh.material.clone();
  const panelSize = new THREE.Box3().setFromObject(doorPanel).getSize(new THREE.Vector3());
  machine.slidingDoor = door;
  machine.doorStroke = panelSize.x - .120;
  machine.lamps = lenses;
  const original = group.getObjectByName('MachineRoot');
  for (const part of [...original.children]) {
    if (!/^(cross-slide|table-t-slot|work-fixture|spindle-housing|spindle-chuck|cutting-tool)/.test(part.name)) {
      part.removeFromParent();
    }
  }
}

$('cnc-shell-demo').addEventListener('click', () => {
  if(previewLocked())return;
  if(armTrials[trialPicker.value]){
    enterGlobalView();
    armTrial=armTrials[trialPicker.value];trialMachiningWindow=null;
    demoStopTick=armTrial.stop;
    playback.seek(armTrial.start);playback.play();setFocusButton($('cnc-shell-demo'));
    document.querySelector('.scene-overlay span:first-child').textContent=
      armTrial.armId+(armTrial.exchange?' · 換爪與正門上下料 · ':' · 工件搬運 · ')+armTrial.station+' · '+armTrial.piece;
    return;
  }
  shellStationId = trialPicker.value;
  const loading = sim.spans.find(s => s.station === shellStationId && s.mode === 'place');
  if (!loading) return;
  const unloading = sim.events.find(e => e.type === 'picked' && e.source === shellStationId &&
    e.piece === loading.piece && e.tick > loading.end);
  if (!unloading) return;
  const station = config.stations[shellStationId];
  enterGlobalView();
  shellTrialView = true;
  trialPieceId = loading.piece;
  applyMonitorCutaway();
  const [tx,tz]=stationPoint(station,.05,1.95);
  const [cx,cz]=stationPoint(station,.05-6.8,1.95+6.2);
  controls.target.set(tx,1.52,tz).multiplyScalar(modelScale);
  camera.position.set(cx,1.52+2.9,cz).multiplyScalar(modelScale);
  controls.update();
  setFocusButton($('cnc-shell-demo'));
  document.querySelector('.scene-overlay span:first-child').textContent =
    [shellStationId, {CNC:'ROBODRILL',GRIND:'平面研磨 · FANUC 控制器風格 · ComfyUI 外殼',WIRE:'ROBOCUT · ComfyUI 外殼',EDM:'成形放電 · ComfyUI 外殼',CMM:'三次元品檢 · ComfyUI 外殼'}[station.type], loading.piece].join(' · ');
  const arrival = sim.spans.find(span => span.taskId === loading.taskId && span.frontTo === shellStationId);
  playback.seek(arrival ? Math.max(arrival.start, loading.start - 50) : loading.start);
  const cutting = processSpans[shellStationId].filter(span => span.piece === loading.piece);
  const pickup = sim.spans.find(span => span.taskId === unloading.taskId && span.station === shellStationId && span.mode === 'pick');
  trialMachiningWindow = {start:cutting[0].start, end:cutting.at(-1).end, pickup:pickup.start};
  playback.rate = 2;
  $('speed-select').value = '2';
  demoStopTick = unloading.tick;
  playback.play();
  updatePanel(sceneState());
});
const modelFiles={CNC:'cnc',GRIND:'grind',WIRE:'wire',EDM:'edm',CMM:'cmm'};
const movingParts={
  CNC:['spindle-housing','spindle-chuck','cutting-tool'],
  GRIND:['grinding-wheel','wheel-center','wheel-spindle','wheel-guard','coolant-nozzle'],
  WIRE:['wire-guide-slide','upper-wire-head','wire-filament','lower-wire-head'],
  EDM:['z-ram','electrode-holder','electrode'],
  CMM:['probe-carriage','probe-quill','probe-stylus','probe-tip'],
};
const machiningContacts={CNC:[0,1.32,.87],GRIND:[-.245,1.82,.59],WIRE:[-.30,1.44,-.20],EDM:[0,2.08,.7],CMM:[0,1.80,.14]};
const machiningColors={CNC:0xd97423,GRIND:0xf09524,WIRE:0x138fb2,EDM:0x7447c4,CMM:0x22a6a8};
const spinAxis=new THREE.Vector3(0,1,0),spinQuaternion=new THREE.Quaternion(),motionOffset=new THREE.Vector3();
function attachMachiningAnimation(group,type){
  const parts=movingParts[type].map(name=>group.getObjectByName(name)).filter(Boolean)
    .map(mesh=>({mesh,position:mesh.position.clone(),quaternion:mesh.quaternion.clone(),
      spin:(type==='CNC'&&mesh.name!=='cutting-tool')||(type==='GRIND'&&['grinding-wheel','wheel-center'].includes(mesh.name))}));
  const effect=new THREE.Group();effect.name='machining-effect';
  effect.position.set(...machiningContacts[type]);effect.visible=false;
  if(type!=='CNC') effect.scale.setScalar(.38);
  const ring=new THREE.Mesh(new THREE.TorusGeometry(.14,.014,7,32),
    new THREE.MeshBasicMaterial({color:machiningColors[type],transparent:true,opacity:.72,depthWrite:false}));
  ring.name='machining-contact-ring';ring.rotation.x=Math.PI/2;effect.add(ring);
  const sparks=Array.from({length:type==='CMM'?0:8},(_,i)=>{
    const mesh=new THREE.Mesh(new THREE.OctahedronGeometry(.035+(i%3)*.009),
      new THREE.MeshBasicMaterial({color:machiningColors[type],transparent:true,opacity:.8,depthWrite:false}));
    mesh.name=`machining-spark-${i}`;effect.add(mesh);return mesh;
  });
  group.add(effect);
  return {parts,effect,ring,sparks,contact:new THREE.Vector3(...machiningContacts[type])};
}
const moduleBaseGeometry=new THREE.BoxGeometry(moduleBase.width,.08,moduleBase.depth);
const moduleBaseMaterial=new THREE.MeshStandardMaterial({color:0x77888b,roughness:.9});
function mountStation(id,station,template) {
  for(const part of machineMeshes[id]?.fallback??[]) modelRoot.remove(part);
  for(let i=machinePickTargets.length-1;i>=0;i--)
    if(machinePickTargets[i].userData.machinePickId===id) machinePickTargets.splice(i,1);
  const group=template.clone(true);
  group.traverse(node=>{if(node.isMesh){node.castShadow=true;node.receiveShadow=true;if(node.material)node.material=node.material.clone();}});
  const base=new THREE.Mesh(moduleBaseGeometry,moduleBaseMaterial);
  base.position.y=-.038;base.name='module-foundation';base.receiveShadow=true;group.add(base);
  group.position.set(station.x,0,station.z);group.rotation.y=station.yaw??0;modelRoot.add(group);
  const doorL=group.getObjectByName('Door_L'),doorR=group.getObjectByName('Door_R');
  const slidingDoor=group.getObjectByName('SlidingDoor');
  machineMeshes[id]={group,slidingDoor,doorStroke:slidingDoor?.userData.stroke,gate:group.getObjectByName('TankGate'),
    doorL,doorR,closedL:doorL?.position.x,closedR:doorR?.position.x,
    lamps:{red:group.getObjectByName('StatusRed'),orange:group.getObjectByName('StatusYellow'),green:group.getObjectByName('StatusGreen')},
    machining:attachMachiningAnimation(group,station.type)};
  group.traverse(node=>{if(node.isMesh && !node.name.startsWith('machining-'))registerMachinePick(node,id);});
}
function mountArm(id){
  armMeshes[id]?.group.removeFromParent();
  const group=templates.robot.clone(true);
  group.traverse(node=>{if(node.isMesh){node.castShadow=true;node.receiveShadow=true;node.material=node.material.clone();}});
  modelRoot.add(group);
  armMeshes[id]={group,shoulder:group.getObjectByName('Shoulder'),elbow:group.getObjectByName('Elbow'),
    wrist:group.getObjectByName('Wrist'),toolRough:group.getObjectByName('ToolRough'),
    toolProtect:group.getObjectByName('ToolProtect'),
    jaws:group.getObjectsByProperty('isMesh',true).filter(mesh=>/^(rough|protect)-jaw/.test(mesh.name))};
  const band=group.getObjectByName('arm-id-band');
  band.material.color.set(armColor(id));
  band.material.emissive.copy(band.material.color).multiplyScalar(.10);
}
Promise.all([...Object.values(modelFiles),'robot','track'].map(name=>loadModel(modelUrl(name)).then(gltf=>[name,gltf.scene])))
  .then(async entries=>{
    templates=Object.fromEntries(entries);
    lightTrack(templates.track);syncRails(true);
    for(const [id,m] of Object.entries(config.stations))mountStation(id,m,templates[modelFiles[m.type]]);
    for(const id of Object.keys(config.armPlacements))mountArm(id);
    applyMonitorCutaway();
    for (const [toolId,entry] of Object.entries(dockTools)) {
      const rough=toolId.includes('ROUGH');
      const tool=templates.robot.getObjectByName(rough?'ToolRough':'ToolProtect').clone(true);
      tool.position.set(entry.seat.x,entry.seat.y,entry.seat.z);
      tool.rotation.y=entry.seat.yaw;
      for (const jaw of tool.children.filter(child=>child.name.includes('jaw')))
        jaw.position.z=Math.sign(jaw.position.z)*(.25+(rough?.055:.060)+.04);
      modelRoot.add(tool);entry.mesh=tool;
    }
    modelsReady=true;syncPlaybackControls();updateDraftBar();if(production)syncProduction();
    try {
      const {scene: shell} = await loadModel(modelUrl('cnc-l01-shell'));
      for (const [id, station] of Object.entries(config.stations)) {
        if (station.type === 'CNC') installCadShell(machineMeshes[id].group, shell, machineMeshes[id], id);
      }
      applyMonitorCutaway();
      cadTemplate=shell;cncShellReady=true;syncPlaybackControls();
    } catch (error) {
      console.error('CNC shell load failed', error);
      if (config.stations[trialPicker.value]?.type==='CNC') $('cnc-shell-demo').title='CNC 外殼載入失敗';
    }
    sceneLoaded.resolve();
    moduleEditor.enable();editButton.disabled=Boolean(production?.locked());
    if(!moduleEditor.editing&&!shellTrialView&&!armTrial) document.querySelector('.scene-overlay span:first-child').textContent=monitorMode
      ?monitorOverlayText():'Blender 3D · 點擊機台物件看機內 · 拖曳旋轉 · 滾輪縮放';
  }).catch(error=>{sceneLoaded.resolve();moduleEditor.unavailable();console.error('Blender model load failed',error);
    document.querySelector('.scene-overlay span:first-child').textContent='3D 模型載入失敗，顯示簡化備援模型';});
const workpieceMeshes={};
// 工件做完線割、放電之後要一直帶著切痕；配方沒有這道工序（SO-002）時永遠不畫。換單重畫時重算
let wireStage, edmStage;
function syncStages(){
  const after=id=>{const i=config.recipe.route.findIndex(step=>step.id===id);return i<0?Infinity:i+1;};
  wireStage=after('WIRE');edmStage=after('EDM');
}
syncStages();
// 線割切痕與放電凹痕避開頂面的微碼與序號（P4-1）：切痕走序號與微碼中間，凹痕放在右邊那一條
const footprint=markFootprint(), kerfZ=(footprint.serialBottom+footprint.symbolTop)/2;
const sinkMarkGeometry = new THREE.PlaneGeometry(.16,.16);
const kerfGeometry = new THREE.PlaneGeometry(1,.012);
const kerfMaterial = new THREE.MeshBasicMaterial({color:0x343a3d});
for(let i=0;i<6;i++) {
  const material=new THREE.MeshStandardMaterial({color:0xb5c8d2,metalness:.76,roughness:.28});
  // 頂面（BoxGeometry 第 3 面）貼標記，貼圖好了才換上；其他面是金屬色
  const top=new THREE.MeshStandardMaterial({color:0xc9d4da,metalness:.35,roughness:.45});
  const mesh=new THREE.Mesh(new THREE.BoxGeometry(.75,.18,.5),[material,material,top,material,material,material]);modelRoot.add(mesh);
  const kerf = new THREE.Mesh(kerfGeometry,kerfMaterial);
  kerf.rotation.x=-Math.PI/2;
  kerf.visible=false;
  mesh.add(kerf);
  mesh.userData.kerf=kerf;
  const mark = new THREE.Mesh(sinkMarkGeometry, new THREE.MeshBasicMaterial({
    color:0x524237, transparent:true, depthWrite:false
  }));
  mark.rotation.x=-Math.PI/2;
  mark.position.set(.375-.16/2-.01,.091,.25-.16/2-.04);
  mark.visible=false;
  mesh.add(mark);
  mesh.userData.sinkMark=mark;
  workpieceMeshes[`P${String(i+1).padStart(2,'0')}`]=mesh;
}
// 工件標記（P4-1）：依批次的配方代碼與日期（沒有批次時是目前工單與今天）。錯件在人工換件前，機台裡那件畫別件的標記。
// 字元混淆只在辨識截圖那一次（P4-3），畫面上不畫
prepareZXingModule({overrides:{locateFile:(path,prefix)=>path.endsWith('.wasm')?zxingWriterWasm:prefix+path},fireImmediately:true});
// 貼圖放快取（P8-1C）：工件頂面正在用的、取像正在等的不淘汰，閒置的留 32 張，淘汰時釋放 GPU 資源
const white=new THREE.Color(0xffffff),capturing=new Map(); // capturing：取像中的貼圖鍵 → 幾次
const workpieceList=()=>Object.values(workpieceMeshes);
const markTextures=createResourceCache({limit:32,
  pinned:key=>capturing.has(key)||workpieceList().some(m=>m.userData.markKey===key),
  release(texture,key){texture.dispose();for(const m of workpieceList())if(m.userData.markKey===key)delete m.userData.markKey;},
  async build(key,mark){
    try{
      await document.fonts.load(MARK.font);
      const canvas=document.createElement('canvas');canvas.width=MARK.width;canvas.height=MARK.height;
      drawMark(canvas.getContext('2d'),{symbol:await dataMatrixSymbol(writeBarcode,mark.code),serial:mark.serial});
      const texture=new THREE.CanvasTexture(canvas);texture.colorSpace=THREE.SRGBColorSpace;texture.anisotropy=8;
      return texture;
    }catch(error){console.error('工件標記貼圖產生失敗',mark.code,error);throw error;}
  }});
const today=()=>{const d=new Date();return [d.getFullYear(),d.getMonth()+1,d.getDate()].map(n=>String(n).padStart(2,'0')).join('');};
// 貼圖畫好才回，還在畫或畫不出來是 null
function markTexture(mark){return markTextures.get(mark.key,mark);}
function pieceMark(id,p,state){
  const batch=sceneBatch&&production.batch;
  if(!batch)return markOf({recipeCode:config.recipe.code,date:today(),piece:id});
  const ops=batch.run.revisions.find(r=>r.revision===batch.state.revision).operations;
  const swapped=batch.run.scenario.inject.filter(x=>x.kind==='swap'&&x.at.piece===id)
    .map(x=>ops.find(op=>op.piece===id&&op.step===x.at.step))
    .find(op=>op&&p.location===op.station&&!p.carriedBy&&state.tick>=op.start&&state.tick<=op.end);
  const piece=swapped?textureFor(batch.run.scenario,swapped,{replaced:batch.state.operations[swapped.id]?.replaced}).piece:id;
  return markOf({recipeCode:batch.run.recipeCode,date:batch.run.date,piece});
}
// 辨識截圖要的貼圖（這一次的錯件、字元混淆）：等貼圖畫好再拍
function markTextureReady(mark){return markTextures.load(mark.key,mark);}
// 辨識相機（P4-3，D3、D7）：每台機台一個，夾具正上方往下拍，離屏渲染不動主畫面。
// 模型與 CNC 外殼載完才綁（截圖要跟實際機台一樣），綁的是這一批快照的布局
const sceneLoaded=Promise.withResolvers();
const captureRig=createCaptureRig({THREE,renderer,scene,scale:()=>modelScale});
async function bindCaptureRig(run){
  await sceneLoaded.promise;
  return inCaptureView(sceneState(),()=>captureRig.bind(batchRun(run,1).config.stations));
}
// 辨識相機拍的是實際的場景，不是使用者正在看的畫面：機內監視會藏別台機台與工件、剖開機殼，
// 機外監視藏別區，上下料試播藏別台。拍的當下切回一般場景，拍完馬上回到使用者的畫面
function inCaptureView(state,shoot){
  const view={monitorMode,shellTrialView};
  monitorMode=false;shellTrialView=false;
  try{applyMonitorCutaway();updateScene(state);return shoot();}
  finally{({monitorMode,shellTrialView}=view);applyMonitorCutaway();updateScene(sceneState());}
}
// 一次辨識截圖：3D 設到關卡那個 tick（工件在夾具上），那件貼上這一次的標記，拍完馬上還原
async function captureGate({run,operation,attempt,tick,replaced}){
  const look=textureFor(run.scenario,operation,{attempt,replaced}),mark=markOf({recipeCode:run.recipeCode,date:run.date,...look});
  // 等貼圖到拍完之間，這張貼圖算使用中，不會被淘汰
  capturing.set(mark.key,(capturing.get(mark.key)??0)+1);
  let shot;
  try{
    const texture=await markTextureReady(mark);
    if(!texture)throw new Error('工件標記貼圖產生失敗');
    if(sceneBatch!==run.id)throw new Error(`3D 沒有在播批次 ${run.id}`);
    shot=inCaptureView(sceneState(tick),()=>{
      const mesh=workpieceMeshes[operation.piece],top=mesh.material[2],before={visible:mesh.visible,map:top.map};
      // 還沒貼過圖的頂面換上貼圖要重編著色器（needsUpdate），還原時也一樣
      mesh.visible=true;top.map=texture;top.needsUpdate=!before.map;
      try{return captureRig.shoot(operation.station);}
      finally{mesh.visible=before.visible;top.map=before.map;top.needsUpdate=!before.map;}
    });
  }finally{
    const n=capturing.get(mark.key)-1;
    if(n)capturing.set(mark.key,n);else{capturing.delete(mark.key);markTextures.sweep();}
  }
  return captureRig.encode(shot);
}
// 頂面跟著工序顏色淡淡染一點（完工綠、加工後藍、素材橘），從上面看還分得出進度
function applyMark(mesh,mark,stageColor){
  const top=mesh.material[2];
  top.color.copy(stageColor).lerp(white,.55);
  if(mesh.userData.markKey===mark.key)return;
  const texture=markTexture(mark);
  if(!texture)return;
  top.map=texture;top.needsUpdate=true;mesh.userData.markKey=mark.key;
}
const labelPoints={...Object.fromEntries(Object.entries(config.stations).map(([k,v])=>[k,[v.x,4.25,v.z]])),
  ...Object.fromEntries(Object.entries(config.stores).map(([k,v])=>[k,[v.x,1.7,v.z]]))};
for(const id of Object.keys(config.armPlacements))labelPoints[id]=[0,2,0];
function addSceneLabel(id) {const el=document.createElement('span');el.className='scene-label';
  if(config.armPlacements[id]){el.dataset.arm=id;el.style.borderColor=armColor(id);}
  if(config.stations[id]){
    const dot=document.createElement('i');dot.className='machine-light off';el.append(dot);
    el.dataset.machine=id;
  }
  el.append(document.createTextNode(id));$('labels').append(el);labelPoints[id].el=el;}
for(const id of Object.keys(labelPoints)) addSceneLabel(id);
function machineNavigationEnabled(){return !moduleEditor?.editing&&(!monitorMode||monitorView==='outside');}
const machineRaycaster=new THREE.Raycaster(),machinePointer=new THREE.Vector2();
function visibleMachinePart(mesh){
  let node=mesh;
  for(;node&&node!==modelRoot;node=node.parent)if(!node.visible)return false;
  return node===modelRoot;
}
function machineAt(event){
  const bounds=canvas.getBoundingClientRect();
  machinePointer.set((event.clientX-bounds.left)/bounds.width*2-1,
    -(event.clientY-bounds.top)/bounds.height*2+1);
  machineRaycaster.setFromCamera(machinePointer,camera);
  const targets=machinePickTargets.filter(mesh=>visibleMachinePart(mesh) &&
    (!monitorMode||config.stations[mesh.userData.machinePickId].zone===monitorZoneSelect.value) &&
    (!shellTrialView||mesh.userData.machinePickId===shellStationId));
  return machineRaycaster.intersectObjects(targets,false)[0]?.object.userData.machinePickId;
}
let machinePointerDown=null;
canvas.addEventListener('pointerdown',event=>{
  if(event.button===0&&machineNavigationEnabled())machinePointerDown=[event.clientX,event.clientY];
});
canvas.addEventListener('pointerup',event=>{
  const start=machinePointerDown;machinePointerDown=null;
  if(!machineNavigationEnabled()||event.button!==0||!start||Math.hypot(event.clientX-start[0],event.clientY-start[1])>5)return;
  const id=machineAt(event);
  if(id)openMachineInterior(id);
});
canvas.addEventListener('pointercancel',()=>{machinePointerDown=null;});
canvas.addEventListener('pointermove',event=>{canvas.style.cursor=machineNavigationEnabled()&&machineAt(event)?'pointer':'';});
canvas.addEventListener('pointerleave',()=>{canvas.style.cursor='';});
function resize(){
  const w=canvas.clientWidth,h=canvas.clientHeight;
  if(!w||!h||canvas.width===Math.round(w*renderer.getPixelRatio())&&canvas.height===Math.round(h*renderer.getPixelRatio())) return;
  renderer.setSize(w,h,false);camera.aspect=w/h;camera.updateProjectionMatrix();
  if(moduleEditor?.editing) moduleEditor.reframe();
  else if(autoOverview&&!monitorMode&&!shellTrialView&&!armTrial) frameOverview();
}
const resizeObserver=new ResizeObserver(resize);resizeObserver.observe($('scene-wrap'));resize();
function updateLabels(){
  const width=canvas.clientWidth,height=canvas.clientHeight;
  const exterior=monitorMode&&monitorView==='outside';
  const areaMachines=exterior?monitorAreaList.find(area=>area.id===monitorZoneSelect.value).targets:null;
  const used=[];
  const compact=width<500, rowHeight=compact?14:19;
  const priority=([id,p])=>{
    if(id===config.activeWire||id===shellStationId&&shellTrialView) return 0;
    if(p.el.classList.contains('has-order')) return 1;
    return armMeshes[id]?2:3;
  };
  for(const [id,p] of Object.entries(labelPoints).sort((a,b)=>priority(a)-priority(b))){
    if(armMeshes[id]){
      const g=armMeshes[id].group;p[0]=g.position.x;p[2]=g.position.z;
    }
    const v=new THREE.Vector3(p[0],p[1],p[2]).multiplyScalar(modelScale).project(camera);
    const outsideTrial = shellTrialView && id !== shellStationId && !armMeshes[id];
    if(outsideTrial||(monitorMode&&!exterior)||(exterior&&!areaMachines.includes(id))||
       Math.abs(v.x)>1||Math.abs(v.y)>1||Math.abs(v.z)>1) {p.el.hidden=true;continue;}
    const half=(id.length*(compact?5:6.4)+(config.stations[id]?21:12))/2;
    const x=Math.max(half+2,Math.min(width-half-2,(v.x*.5+.5)*width)), base=(-v.y*.5+.5)*height;
    const dy=[0,-rowHeight,-2*rowHeight,rowHeight,2*rowHeight].find(offset=>{
      const y=base+offset;
      return y>=rowHeight && y<=height-6 &&
        !used.some(r=>x+half>r.left && x-half<r.right && y>r.top && y-rowHeight<r.bottom);
    });
    if(dy===undefined) {p.el.hidden=true;continue;}
    const y=base+dy;
    used.push({left:x-half-2,right:x+half+2,top:y-rowHeight,bottom:y});
    p.el.hidden=false;
    p.el.classList.toggle('active-wire',id===config.activeWire);
    p.el.classList.toggle('below-anchor',dy>0);
    p.el.style.left=x+'px';p.el.style.top=y+'px';
    p.el.style.setProperty('--leader',(dy>0?Math.max(0,dy-rowHeight):-dy)+'px');
  }
}
function updateScene(state){
  for(const [id,{rotor,baseYaw}] of turntableRotors){
    let yaw=baseYaw;
    for(const span of turntableSpans[id]??[]){
      if(state.tick<span.start)break;
      yaw=span.yawStart+span.yawTravel*Math.min(1,(state.tick-span.start)/(span.end-span.start));
    }
    rotor.rotation.y=yaw-baseYaw;
  }
  for(const [id,arm] of Object.entries(state.arms)){
    const obj=armMeshes[id];obj.group.position.set(arm.position[0],0,arm.position[1]);
    const carrying=Object.values(state.pieces).some(p=>p.carriedBy===id);
    if (obj.wrist) poseFrontRobot(obj,arm.railYaw,armPose(arm,carrying));
    if(obj.claw)obj.claw.material.color.set(arm.mountedTool?.includes('PROTECT')?0xa8e5c7:0xe9d9a6);
    if(obj.toolRough)obj.toolRough.visible=Boolean(arm.mountedTool?.includes('ROUGH'));
    if(obj.toolProtect)obj.toolProtect.visible=Boolean(arm.mountedTool?.includes('PROTECT'));
  }
  for (const [id,entry] of Object.entries(dockTools)) if(entry.mesh)
    entry.mesh.visible=!(monitorMode && monitorView==='inside') && !Object.values(state.arms).some(a=>a.mountedTool===id);
  for(const [id,m] of Object.entries(state.machines)){
    const obj=machineMeshes[id];
    poseMachineDoor(obj, m.doorFraction);
    updateMachineLamp(obj.lamps,m.status);
    if(obj.machining){
      const animation=obj.machining;
      const frame=machiningFrame(state.tick,processSpanAt(id,state.tick),config.stations[id].type,m.status);
      motionOffset.set(...frame.offset);
      for(const part of animation.parts){
        part.mesh.position.copy(part.position).add(motionOffset);
        part.mesh.quaternion.copy(part.quaternion);
        if(part.spin){
          spinQuaternion.setFromAxisAngle(spinAxis,frame.phase*4);
          part.mesh.quaternion.multiply(spinQuaternion);
        }
      }
      const grind = config.stations[id].type==='GRIND';
      const wire = config.stations[id].type==='WIRE';
      const edm = config.stations[id].type==='EDM';
      const cmm = config.stations[id].type==='CMM';
      const inView = (monitorMode&&monitorView==='inside'&&monitorTargetSelect.value===id) ||
        ((grind||wire||edm||cmm)&&shellTrialView&&shellStationId===id);
      animation.effect.visible=frame.active && inView && (!grind || wheelOnStock(frame.progress)) && (!edm || edmDischarging(frame.progress)) &&
        (!cmm || (frame.progress>=.12 && frame.progress<.88)) &&
        (!wire || animation.contact.z+motionOffset.z >= frontFixture(config.stations[id]).depth-.375);
      if(animation.effect.visible){
        animation.effect.position.copy(animation.contact).add(motionOffset);
        if(edm){
          // Show a local discharge at the perimeter of the square copper electrode.
          animation.effect.position.x+=.105*Math.sin(frame.phase*2);
          animation.effect.position.z+=.116;
        }
        animation.ring.material.opacity=.52+frame.pulse*.24;
        for(const [index,spark] of animation.sparks.entries()){
          const angle=frame.phase*3+index*Math.PI/4;
          const radius=.09+(index%3)*.04;
          spark.position.set(Math.cos(angle)*radius,.04+.15*Math.abs(Math.sin(angle*1.3)),Math.sin(angle)*radius*.7);
          spark.material.opacity=.4+.55*Math.abs(Math.sin(angle+frame.phase));
        }
      }
    }
    labelPoints[id].el.firstElementChild.className=`machine-light ${machineLampState(m.status)||'off'}`;
    const orderId=m.piece&&state.pieces[m.piece]?.orderId;
    const label=labelPoints[id].el;
    label.classList.toggle('has-order',Boolean(orderId));
    if(orderId)label.style.setProperty('--order-color',orderColors[orderId]);
    else label.style.removeProperty('--order-color');
    const statusText=machineStatusText(m.status,config.stations[id].type);
    label.title=orderId?`${id} · ${orderId} · ${statusText}`:`${id} · ${statusText}`;
  }
  for(const [id,p] of Object.entries(state.pieces)){
    const mesh=workpieceMeshes[id];
    if(p.isolated){mesh.visible=false;continue;}
    mesh.visible=(!shellTrialView || id===trialPieceId) &&
      (!monitorMode||monitorView!=='inside'||(p.location===monitorTargetSelect.value&&!p.carriedBy));
    mesh.rotation.y=0;
    if(p.carriedBy){const obj=armMeshes[p.carriedBy];
      if(obj.wrist){
        mesh.position.set(gripOffset.forward,gripOffset.height,0);
        obj.wrist.localToWorld(mesh.position);modelRoot.worldToLocal(mesh.position);mesh.rotation.y=armPose(state.arms[p.carriedBy],true).yaw;
      } else {const a=obj.group.position;mesh.position.set(a.x+1.7,config.railHeightM+1.5,a.z);}}
    else if(config.stations[p.location]){
      const s=config.stations[p.location];
      mesh.position.set(...fixturePosition(s));
      mesh.rotation.y=(s.yaw??0)+Math.PI/2;
    }
    else if(config.fixtures[p.location]){
      const f=config.fixtures[p.location];mesh.position.set(f.x,handoffTopY+.09,f.z);mesh.rotation.y=f.yaw;
    }
    else {const slot=storeSlot(config.stores[p.location],id);mesh.position.set(slot.x,slot.y,slot.z);mesh.rotation.y=slot.yaw;}
    const cutting=config.stations[p.location]?.type==='WIRE' && processSpanAt(p.location,state.tick);
    const progress=p.stage>=wireStage ? 1 : cutting ? (state.tick-cutting.start)/(cutting.end-cutting.start) : 0;
    const length=wireSlotLength(progress), kerf=mesh.userData.kerf;
    kerf.visible=length>0;
    kerf.position.set(.375-length/2,.0905,kerfZ);
    kerf.scale.x=length;
    const sinking=config.stations[p.location]?.type==='EDM' && processSpanAt(p.location,state.tick);
    const burn=p.stage>=edmStage ? 1 : sinking ? edmSurfaceProgress((state.tick-sinking.start)/(sinking.end-sinking.start)) : 0;
    mesh.userData.sinkMark.visible=burn>0;
    mesh.userData.sinkMark.material.opacity=.72*burn;
    const [side]=mesh.material;
    side.color.set(p.done?0x8bd5ad:p.stage>=2?0xc2d9ee:0xc6a982);
    applyMark(mesh,pieceMark(id,p,state),side.color);
  }
}
// 看板與甘特圖看的批次（P3-4）：歷史選單選了別批就看那一批（3D 與當前批次不受影響）；
// 否則 3D 在播批次時看那一批，沒有批次時看正式布局的預排
const boardView=()=>viewedRun??(sceneBatch?production.batch:null);
// 批次的布局與時刻表（重跑快照，預設生效中的版本）；沒有批次時是正式布局
const boardRun=(view,revision=view?.state.revision)=>view?batchRun(view.run,revision):live;
let ganttNow=null;
function renderGantt(){
  const view=boardView();
  const revision=view&&ganttRevision?.run===view.run.id&&ganttRevision.revision<view.state.revision?ganttRevision.revision:view?.state.revision;
  const {config:c,run:s,problems}=boardRun(view,revision);
  ganttNow=s.stats?ganttModel(c,s,view,{revision}):null;
  drawGantt($('gantt'),ganttNow,{format,onPick:pickPiece,problem:ganttNow?null:problems.join('、')+'。接軌後可回放工單。',
    onRevision:n=>{ganttRevision=view&&{run:view.run.id,revision:n};renderGantt();}});
}
function pickPiece(piece){
  if(!boardView())return;
  productionBoard.pick(piece);
  workspace.go('#piece-panel');
}
renderGantt();
const batchStatusText={ready:'就緒',running:'生產中',stopped:'停線',completed:'完成',terminated:'已終止'};
const recognitionText={match:'辨識一致',mismatch:'確認錯件',unreadable:'讀不到',low_confidence:'低信心'};
const eventName={accepted:'接單',execution_started:'放行執行',tool_changed:'工具確認',picked:'取件完成',placed:'放件確認',task_completed:'任務完成',process_started:'加工開始',process_completed:'加工完成',machine_faulted:'機台異常',machine_recovered:'異常解除'};
let dashboardSignature='';
const minutesText=m=>`${m.toFixed(1)} 分`;
function renderProductionDashboard(state){
  const {orders,machineOrders,faults}=productionStatus(sim,state);
  // 訂單卡看看板的批次（歷史選單選的那一批也算）；機台格是 3D 的狀態，辨識結果只在 3D 播的就是這一批時加上
  const view=boardView(),recognized=view&&!viewedRun?latestRecognition(view):{};
  const orderDef=ORDERS[view?view.run.orderId:changes.length?plan.draft.orderId:plan.applied.orderId];
  const signature=JSON.stringify({orders,machineOrders,faults,view:viewSignature(view),
    machineStates:Object.values(state.machines).map(machine=>machine.status)});
  if(signature===dashboardSignature)return;
  dashboardSignature=signature;
  $('order-count').textContent=`${orders.length} 筆`;
  const orderCards=orders.map(order=>{
    const card=document.createElement('article');card.className='order-status-card';
    card.style.setProperty('--order-color',order.color);
    const heading=document.createElement('div');heading.className='order-status-heading';
    const name=document.createElement('strong');name.textContent=orderDef?`${orderDef.id} · ${order.id}`:order.id;
    const status=document.createElement('span');status.textContent=order.status;
    heading.append(name,status);
    const progress=document.createElement('div');progress.className='order-progress';
    const fill=document.createElement('i');fill.style.width=`${order.done/order.total*100}%`;progress.append(fill);
    // 有批次時完工、隔離、未完成看批次帳（MES 確認的出站），沒有批次時看預排
    const due=orderDef?.dueMinutes,viewSim=view&&boardRun(view).run;
    const sum=viewSim?.stats?orderSummary(view,orderDef,viewSim.stats.completedAtMinutes):null;
    if(sum){fill.style.width=`${sum.done/sum.total*100}%`;status.textContent=batchStatusText[view.state.status]??status.textContent;}
    const detail=document.createElement('div');detail.className='order-status-detail';
    const quantity=document.createElement('span');quantity.textContent=sum
      ?`完工 ${sum.done} · 隔離 ${sum.isolated} · 未完成 ${sum.open} / ${sum.total} 件`:`完工 ${order.done} / ${order.total} 件`;
    const machines=document.createElement('span');machines.textContent=viewedRun?`回看 ${viewedRun.run.id}`:order.machines.length
      ?`機台 ${order.machines.join('、')}`:'目前沒有占用機台';
    detail.append(quantity,machines);card.append(heading,progress,detail);
    const estimate=sum?.estimateMinutes??(sim.stats?.completedAtMinutes);
    if(due!=null&&estimate!=null){
      const timing=document.createElement('div');timing.className='order-status-detail order-due';
      const late=estimate>due;timing.dataset.late=String(late);
      timing.append(Object.assign(document.createElement('span'),{textContent:`交期 ${due} 分`}),
        Object.assign(document.createElement('span'),{textContent:`預估完工 ${minutesText(estimate)}${late?`（晚 ${minutesText(estimate-due)}）`:''}`}));
      card.append(timing);
    }
    return card;
  });
  $('order-list').replaceChildren(...orderCards);
  const tiles=Object.entries(state.machines).map(([id,machine])=>{
    const tile=document.createElement('div');tile.className='order-machine-tile';
    const orderId=machineOrders[id];
    if(orderId){tile.classList.add('occupied');tile.style.setProperty('--order-color',orderColors[orderId]);}
    if(machine.faulted)tile.classList.add('faulted');
    const name=document.createElement('strong');name.textContent=id;
    const detail=document.createElement('span');detail.textContent=orderId
      ?`${orderId} · ${machineStatusText(machine.status,config.stations[id].type)}`:machineStatusText(machine.status,config.stations[id].type);
    tile.title=`${id} · ${detail.textContent}`;
    tile.append(name,detail);
    const read=recognized[id];
    if(read){
      const mark=document.createElement('span');mark.className=`tile-recognition ${read.result}`;
      mark.textContent=`${recognitionText[read.result]} ${read.piece}`;tile.title+=` · 最新辨識 ${mark.textContent}`;tile.append(mark);
    }
    return tile;
  });
  $('order-machine-map').replaceChildren(...tiles);
  $('fault-count').textContent=`${faults.length} 台`;
  $('fault-list').closest('.fault-panel').dataset.fault=String(faults.length>0);
  const faultRows=faults.map(fault=>{
    const row=document.createElement('div');row.className='fault-row';
    const id=document.createElement('strong');id.textContent=fault.id;
    const code=document.createElement('code');code.textContent=fault.code == null || fault.code === ''
      ?'未提供故障碼':String(fault.code);
    row.append(id,code);return row;
  });
  if(!faultRows.length){
    const empty=document.createElement('div');empty.className='fault-empty';
    empty.textContent='目前沒有故障碼';faultRows.push(empty);
  }
  $('fault-list').replaceChildren(...faultRows);
}
$('machine-status-list').addEventListener('click',event=>{
  const row=event.target.closest('[data-machine]');
  if(row)openMachineInterior(row.dataset.machine);
});
function updatePanel(state){
  renderProductionDashboard(state);
  visionPip?.render();
  drawRailMap(config,state,config.activeWire);
  $('clock-big').textContent=format(state.tick);
  $('scene-tick').textContent=`T + ${format(state.tick)}`;
  $('time-current').textContent=format(state.tick);
  $('seek').value=String(state.tick);
  paintRange($('seek'));
  const percent=sim.durationTicks>0?Math.floor(state.tick*100/sim.durationTicks):null;
  const gaugeLabel=percent===null?'—':percent+'%';
  if(gaugeValue.textContent!==gaugeLabel){
    gaugeValue.textContent=gaugeLabel;
    playbackGauge.style.setProperty('--progress',(percent??0)+'%');
    playbackGauge.setAttribute('aria-valuenow',String(percent??0));
    playbackGauge.setAttribute('aria-valuetext',percent===null?'等待接軌':gaugeLabel);
    playbackGauge.title='回放進度 '+gaugeLabel;
  }
  $('metric-done').textContent=state.stock.FG;
  $('metric-steps').textContent=sim.stats?completedOperations(sim,state):'—';
  $('stock-list').innerHTML=Object.entries(state.stock).map(([id,n])=>`<div class="stock-row" data-store="${id}"><div class="stock-head"><span>${id}</span><b>${n} / ${config.stockCapacity[id]}</b></div><div class="stock-cells">${Array.from({length:config.stockCapacity[id]},(_,i)=>`<i class="${i<n?'filled':''}"></i>`).join('')}</div></div>`).join('');
  renderStations(config,state.machines,monitorMode&&monitorView==='inside'?monitorTargetSelect.value:null);
  workspace?.render(state);
  if(monitorMode){
    const id=monitorTargetSelect.value;
    const machine=state.machines[id];
    const cycle=monitorView==='inside'?processCycleAt(id,state.tick):null;
    const frame=cycle&&machine
      ?machiningFrame(state.tick,cycle.span,config.stations[id].type,machine.status)
      :{active:false};
    $('machining-hud').hidden=!frame.active;
    if(frame.active){
      const titles={CNC:'主軸切削',GRIND:'砂輪研磨',WIRE:'線割加工',EDM:'放電加工',CMM:'三次元尺寸品檢'};
      const progress=Math.round((state.tick-cycle.start)/(cycle.end-cycle.start)*100);
      $('machining-hud-title').textContent=titles[config.stations[id].type];
      $('machining-hud-progress').textContent=`${progress}%`;
      $('machining-hud-fill').style.width=`${progress}%`;
    }
    $('monitor-feed-status').textContent=monitorView==='inside'?machineStatusText(machine.status,config.stations[id].type)
      :`${monitorAreaList.find(area=>area.id===monitorZoneSelect.value).targets.length} 個監視位置`;
  }else $('machining-hud').hidden=true;
  $('arms-list').innerHTML=Object.values(state.arms).map(a=>`<div class="arm-card"><div class="arm-head"><b>${a.id}</b><span>${armStatusText[a.status]??a.status}</span></div><small>${a.activeLabel||'待機'}<br>${a.tool||'未裝夾爪'}${a.task?` · ${a.task}`:''}</small></div>`).join('');
  const traced=boardView();
  $('event-list').innerHTML=(traced?batchTrace(traced).map(e=>`<div class="event-row batch"><time>${format(e.tick)}</time>${e.text}</div>`).join(''):'')
    +state.recent.slice().reverse().slice(0,traced?6:Infinity).map(e=>`<div class="event-row"><time>${format(e.tick)}</time>${config.stations[e.machine]?.type==='CMM'&&e.type==='process_started'?'品檢開始':config.stations[e.machine]?.type==='CMM'&&e.type==='process_completed'?'品檢完成':eventName[e.type]||e.type} · ${e.piece||e.arm||''} ${e.machine||e.dest||e.source||e.tool||''}</div>`).join('');
  if(ganttNow)moveGantt($('gantt'),viewedRun?viewedRun.state.tick:state.tick,ganttNow.durationTicks);
  const batch=sceneBatch&&production.batch,status=batch?.state.status;
  const run=moduleEditor?.editing?'editing':batch?'batch-'+status:changes.length?'draft':!sim.stats?'blocked':playback.playing?'running':
    state.tick===sim.durationTicks?'complete':state.tick===0?'ready':'paused';
  document.body.dataset.run=run;
  $('run-status').textContent=run==='editing'?moduleEditor.editedId+' 擺放預覽':run==='blocked'?preview.problems[0]
    :status==='running'&&production.wait?production.wait.text:runText[run]+(batch&&preview.recomputed?' · 動畫依目前程式重算，實績以紀錄為準':'');
  $('play-btn').textContent=batch?(status==='running'?'生產中':status==='stopped'?'停線中':production.clock.playing?'❚❚ 暫停':'▶ 回看')
    :changes.length?'套用後回放':!sim.stats?'等待接軌':playback.playing?'❚❚ 暫停':state.tick===0?'▶ 開始回放':'▶ 繼續回放';
}
// 時間軸三個入口：播批次時交給驅動端（它只在回看時動），否則是草稿預覽的時鐘
$('play-btn').addEventListener('click',()=>{
  if(sceneBatch){production.clock.playing?production.pause():production.play();}
  else if(playback.playing)playback.pause();else {if(playback.tick>=sim.durationTicks)playback.seek(0);playback.play();}
  updatePanel(sceneState());
});
$('reset-btn').addEventListener('click',()=>{
  if(sceneBatch){production.pause();production.seek(0);}
  else {demoStopTick=null;armTrial=null;playback.pause();playback.seek(0);}
  updatePanel(sceneState());
});
$('seek').addEventListener('input',e=>{
  if(sceneBatch)production.seek(Number(e.target.value));
  else {demoStopTick=null;armTrial=null;playback.pause();playback.seek(Number(e.target.value));}
  updatePanel(sceneState());
});
$('speed-select').addEventListener('change',e=>{if(armTrial){armTrial=null;demoStopTick=null;}trialMachiningWindow=null;
  playback.rate=Number(e.target.value);production?.setRate(playback.rate);});
let lastPanel=-Infinity;
function frame(now){
  requestAnimationFrame(frame);
  // 播批次時只有驅動端推時鐘：生產中走到關卡就停，做完關卡才往下；回看照倍率走
  if (sceneBatch) production.advance(now);
  else if (armTrial && demoStopTick!==null) {
    const t=playback.tick, trial=armTrial;
    const span=sim.spans.find(s=>s.arm===trial.armId && s.start<=t && t<s.end);
    const rate=t>=trial.done && t<trial.pickup ? 600 : t>=trial.machining && t<trial.done ? 60 :
      ['tool','action'].includes(span?.category) ? 2 : 30;
    playback.rate=rate; $('speed-select').value=String(rate);
    const boundary=[span?.end,trial.machining,trial.done,trial.pickup,trial.stop].filter(v=>v>t).sort((a,b)=>a-b)[0];
    playback.advance(now);
    if(playback.tick>boundary)playback.seek(boundary);
  } else if (shellTrialView && demoStopTick !== null && trialMachiningWindow) {
    const {start, end, pickup} = trialMachiningWindow;
    const boundary = [start,end,pickup].find(tick => tick > playback.tick);
    const rate = playback.tick < start || playback.tick >= pickup ? 2 : playback.tick < end ? 60 : 600;
    playback.rate = rate;
    $('speed-select').value = String(rate);
    playback.advance(now);
    if (boundary != null && playback.tick > boundary) playback.seek(boundary);
  } else playback.advance(now);
  if (demoStopTick!==null && playback.tick>=demoStopTick) {
    playback.seek(demoStopTick); playback.pause(); demoStopTick=null;
  }
  const state=sceneState();
  updateScene(state);
  layoutPreview.update(now);
  if (armTrial) {
    const station=config.stations[armTrial.station], a=state.arms[armTrial.armId];
    const atMachine=state.tick>=armTrial.machining && state.tick<armTrial.pickup;
    const [x,z]=atMachine?stationPoint(station,0,1.6):a.position;
    controls.target.set(x,1.44,z).multiplyScalar(modelScale);
    const offset=new THREE.Vector3(-6,3.8,6.4).applyAxisAngle(spinAxis,atMachine?(station.yaw??0):0);
    camera.position.copy(controls.target).addScaledVector(offset,modelScale);
  }
  if(!monitorMode&&!moduleEditor?.editing) controls.update();
  if(!$('command').hidden)updateLabels();
  if(now-lastPanel>110){updatePanel(state);lastPanel=now;showcase?.tick();showcasePanel?.render();}
  if(!$('command').hidden)renderer.render(scene,camera);
}
// 編輯器確定部署只改草稿；套用通過檢查與模擬才換正式布局；捨棄讓草稿回到正式布局。
function editModule(row,pose){
  layoutPreview.finish();
  plan=editDraft(plan,{layout:commitModule(layout,row,pose,plan.draft.resources.floor)});applyProblems=[];savePlan();redraw(row.id);
}
// 套用與建批走 application/plan-apply.js 的四步（P8-1B）：準備（只試算一次）→ 伺服器核對 → 送出前複核 → 提交與建批。
// 三單展示的檢查（CR-04）在改寫正式布局之前，和按鈕狀態同一套規則；正式布局在伺服器重算相符之後才換（P7-1）
// 套用成功就用新的正式布局建批次（D2）；三單展示要它在第 1 版派工確認後自動開始
// refusal：這次核對不過的原因。可能只是連線中斷，所以按鈕留著可以再送一次核對
let produceNext=false,refusal=null;
const planApply=createPlanApply({production,host:{
  plan:()=>plan,
  terms:()=>({scenario:scenarioName,lease:control?.held?control.current?.epoch??null:null}),
  get showcase(){return showcase;},
  commit(out){plan=out.plan;live=out.result;applyProblems=[];savePlan();redraw();setEditMode(false);},
  changed:()=>updateDraftBar(),
}});
async function applyDraftNow(){
  if(planApply.applying)return;
  if(planApply.block()){updateDraftBar();return;}
  moduleEditor.cancel();layoutPreview.finish();
  produceNext=false;
  const out=await planApply.apply();
  if(!out)return;
  if(out.problems){applyProblems=out.problems;refusal=out.retry?out.problems:null;updateDraftBar();return;}
  const auto=produceNext;produceNext=false;
  createBatch(auto);
}
// 情境選單（P3-5）：下一批用哪個情境，注入目標依正式布局的工序解析（P03 第 3 道）
let scenarioName='baseline',scenarioCache=null;
function scenarioOptions(){
  if(scenarioCache?.run!==live.run){
    const ops=live.run.stats?operationsOf(live.run):[];
    scenarioCache={run:live.run,list:PRESETS.map(p=>{
      const lost=ops.length?missingTargets(presetScenario(p.name,ops),ops):[];
      return {name:p.name,label:p.label,missing:lost.length?`${plan.applied.orderId} 沒有 ${lost[0].piece} 的 ${lost[0].step}`:null};})};
  }
  return scenarioCache.list;
}
// 就緒還沒開始時換情境就重建這一批（舊的記終止）；三單展示中只記下來給下一批
function pickScenario(name){
  scenarioName=name;
  if(production?.status()==='ready'&&!showcase?.running())createBatch(false);
  else productionBar.render();
}
// 批次帶著正式布局、資源與時刻表的工序（newRun），批次帳給代號。核准編號在批次建好前不換：
// 沒收到回覆再按一次，送的是同一份請求，伺服器回同一批，不會多建
function createBatch(autoStart=false){return planApply.produce(live,{autoStart});}
// 資源面板改的是草稿的場地、庫存與單價，跟拖模組一樣讓版號加一、試算重跑
function editResources(resources){plan=editDraft(plan,{resources},{manual:true});applyProblems=[];savePlan();redraw();}
const resourcePanel=mountResourcePanel({getDraft:()=>plan.draft,onChange:editResources});
function discardPlan(){moduleEditor.cancel();layoutPreview.finish();plan=discardDraft(plan);applyProblems=[];savePlan();redraw();setEditMode(false);showcase?.discarded();}
// 「編輯」開關：按下才進入產線佈置，並切到全局檢視。儲存套用或捨棄後自動關掉。
const editButton=$('edit-mode-btn');
function setEditMode(on){
  if(on&&production?.locked())return;
  document.body.classList.toggle('editing-layout',on);
  editMode=on;editButton.classList.toggle('active',on);editButton.setAttribute('aria-pressed',String(on));
  moduleEditor.setActive(on);
  if(on&&globalButton.getAttribute('aria-pressed')!=='true')enterGlobalView();
  // 回看中按編輯：3D 從批次換回正式布局與草稿
  if(production&&sceneSource()!==sceneBatch)redraw();
}
editButton.addEventListener('click',()=>setEditMode(!editMode));
function redraw(focusId=trialPicker.value){
  showDraft();
  playback=new PlaybackClock(sim.durationTicks);playback.rate=Number($('speed-select').value);
  ({processSpans,turntableSpans,armTrials}=indexRun(sim));
  const state=sceneState();
  orderColors=productionStatus(sim,state).colors;
  demoStopTick=null;trialMachiningWindow=null;armTrial=null;shellTrialView=false;
  syncFloor();syncModules();syncRails();markDiff();
  drawRailMap=createRailMap($('rail-map'),mapGuides(config.layoutRails));
  monitorAreaList=monitorAreas(config);fillMonitorTargets();
  dashboardSignature='';syncStages();fillTrialPicker(focusId);renderGantt();updateRunSummary();updateDraftBar();resourcePanel.sync();optionTable?.sync();
  orderSelect.value=plan.draft.orderId;productionBar?.render();workOrderPanel?.sync();
  updateScene(state);updatePanel(state);updateLabels();syncPlaybackControls();moduleEditor.sync();
}
// 場景裡的機台與手臂跟著草稿：草稿沒有的拿掉，新的裝上，搬過的移到新位置
function unmount(id){
  const obj=machineMeshes[id]??armMeshes[id];
  obj.group?.removeFromParent();for(const part of obj.fallback??[])part.removeFromParent();
  for(let i=machinePickTargets.length-1;i>=0;i--)if(machinePickTargets[i].userData.machinePickId===id)machinePickTargets.splice(i,1);
  labelPoints[id]?.el.remove();delete labelPoints[id];delete machineMeshes[id];delete armMeshes[id];
}
function syncFixtures(){
  for(const [id,group] of Object.entries(fixtureMeshes))if(!config.fixtures[id]){group.removeFromParent();delete fixtureMeshes[id];}
  for(const [id,f] of Object.entries(config.fixtures)){
    if(!fixtureMeshes[id]){fixtureMeshes[id]=fixtureTemplate(f.type).clone(true);modelRoot.add(fixtureMeshes[id]);}
    fixtureMeshes[id].position.set(f.x,0,f.z);fixtureMeshes[id].rotation.y=f.yaw;
  }
}
syncFixtures();
function syncModules(){
  syncFixtures();
  for(const id of Object.keys(machineMeshes))if(!config.stations[id])unmount(id);
  for(const id of Object.keys(armMeshes))if(!config.armPlacements[id])unmount(id);
  for(const [id,station] of Object.entries(config.stations)){
    if(machineMeshes[id]){
      machineMeshes[id].group.position.set(station.x,0,station.z);machineMeshes[id].group.rotation.y=station.yaw;
      labelPoints[id][0]=station.x;labelPoints[id][2]=station.z;continue;
    }
    mountStation(id,station,templates[modelFiles[station.type]]);
    if(station.type==='CNC'&&cadTemplate)installCadShell(machineMeshes[id].group,cadTemplate,machineMeshes[id],id);
    labelPoints[id]=[station.x,4.25,station.z];addSceneLabel(id);
  }
  for(const id of Object.keys(config.armPlacements))if(!armMeshes[id]){mountArm(id);labelPoints[id]=[0,2,0];addSceneLabel(id);}
}
function updateDraftBar(){
  const dirty=changes.length>0,draftRun=dirty&&sceneBatch?runLayout(plan.draft.layout,plan.draft.orderId,plan.draft.resources):preview;
  const problems=applyProblems.length?applyProblems:dirty?draftRun.problems:[];
  const blocked=dirty?planApply.block():null;
  const listed=changes.slice(0,4).join('、')+(changes.length>4?'…':'');
  $('draft-state').textContent=`草稿 r${plan.draft.revision} · `+(dirty?`和正式布局差 ${changes.length} 處：${listed}`:'和正式布局相同');
  const minutes=run=>run.stats?run.stats.completedAtMinutes.toFixed(2)+' 分鐘':'無法回放';
  $('draft-note').textContent=problems.length?'無法套用：'+problems.join('、'):blocked?'還不能套用：'+blocked
    :`套用後完工 ${minutes(draftRun.run)}（目前 ${minutes(live.run)}）`+(production?' · 套用後建立批次並送出 MES 派工':'');
  $('draft-note').dataset.tone=problems.length||blocked?'blocked':dirty?'preview':'';
  // 部署完成（草稿有改動、沒有正在擺放的模組）才在 3D 畫面跳出儲存套用與捨棄
  $('draft-actions').hidden=!modelsReady||!dirty||Boolean(moduleEditor?.editing);
  // 動畫播完才算方案可確認
  $('draft-apply').disabled=planApply.applying||(problems.length>0&&problems!==refusal)||layoutPreview.busy||Boolean(blocked);
  $('draft-apply').textContent=planApply.applying?'核對中…':showcase?.state?.phase==='confirm'?'確認套用':'儲存套用';
  $('draft-apply').title=blocked??(layoutPreview.busy?'改動動畫播完才能套用':'');
}
// 草稿和正式布局（規劃起點）的差異：3D 地面標色，草稿列列出各類數量與庫存變動，滑過看起訖位置
const spotText=s=>s.dock??`(${s.x}, ${s.z})`;
function markDiff(){
  const diff=changes.length&&!sceneBatch?layoutDiff(plan.applied.layout,layout):null;
  layoutPreview.mark(diff,plan.applied.layout,layout);
  const line=$('draft-diff');line.hidden=!diff;if(!diff)return;
  const stock=Object.entries(diff.stock).map(([t,n])=>`${catalog[t].label} ${n>0?'調出':'退回'} ${Math.abs(n)} ${unitLabel(t)}`);
  line.replaceChildren(...KINDS.map(k=>{
    const item=document.createElement('span');item.style.setProperty('--kind','#'+kindColors[k].toString(16).padStart(6,'0'));
    item.textContent=`${kindLabels[k]} ${diff.counts[k]}`;return item;
  }),`庫存：${stock.join('、')||'不變'}`);
  line.title=diff.entries.filter(e=>e.kind!=='kept').map(e=>`${kindLabels[e.kind]} ${e.id}：`
    +(e.kind==='added'?spotText(e.after):e.kind==='removed'?spotText(e.before)+' → 料區':spotText(e.before)+' → '+spotText(e.after))).join('\n');
}

$('draft-apply').addEventListener('click',applyDraftNow);
$('draft-discard').addEventListener('click',discardPlan);
function frameModuleEditor(pose,wide,type) {
  const positions=type==='wire'?[pose,...sockets.map(dockPlacement),{x:19,z:-1}]:[pose];
  const xs=positions.map(p=>p.x),zs=positions.map(p=>p.z),pad=type==='wire'?3:7;
  const {floor}=plan.draft.resources;
  const x0=wide?-floor.width/2:Math.min(...xs)-pad,x1=wide?floor.width/2:Math.max(...xs)+pad;
  const z0=wide?-floor.depth/2:Math.min(...zs)-pad,z1=wide?floor.depth/2:Math.max(...zs)+pad;
  const center=new THREE.Vector3((x0+x1)/2,2,(z0+z1)/2);
  const direction=new THREE.Vector3(0,.85,.53).normalize();
  const up=new THREE.Vector3(0,direction.z,-direction.y);
  const tan=Math.tan(camera.fov*Math.PI/360);
  let distance=0;
  for(const x of [x0,x1]) for(const y of [0,4.5]) for(const z of [z0,z1]){
    const delta=new THREE.Vector3(x,y,z).sub(center);
    const fit=Math.max(Math.abs(delta.x)/(tan*camera.aspect),Math.abs(delta.dot(up))/tan);
    distance=Math.max(distance,delta.dot(direction)+fit);
  }
  controls.target.copy(center).multiplyScalar(modelScale);
  camera.far=Math.max(250,(distance*1.08+45)*modelScale);camera.updateProjectionMatrix();
  camera.position.copy(controls.target).addScaledVector(direction,distance*1.08*modelScale);
  camera.lookAt(controls.target);camera.updateMatrixWorld();
}
const objectOf=id=>machineMeshes[id]?.group??armMeshes[id]?.group??fixtureMeshes[id]??railMeshes.get(id);
// 料區：場地南側中間，Hermes 新增的模組從這裡飛到停靠位，退回的飛回這裡
const layoutPreview=createLayoutPreview({modelRoot,getObject:objectOf,
  staging:()=>({x:2,z:plan.draft.resources.floor.depth/2-2}),onIdle:updateDraftBar});
moduleEditor=createModuleEditor({
  canvas,camera,modelRoot,getLayout:()=>layout,getFloor:()=>plan.draft.resources.floor,getConfig:()=>config,frameEditor:frameModuleEditor,
  getObject:objectOf,
  getTemplate:row=>groupOf(row)==='rail'?railTemplate(row.shape):groupOf(row)==='robot'?templates.robot:
    groupOf(row)==='fixture'?fixtureTemplate(row.type):
    // 出廠機台（CNC-L01 等）不在場上時（Hermes 或工具腳本建的線用 CNC-ROUGH-01 等代號），改用載入的模型
    machineMeshes[catalog[row.type].source]?.group??templates[catalog[row.type].model],
  beginEditing(pose,id,wide,type){
    playback.pause();trialMachiningWindow=null;
    enterGlobalView();
    autoOverview=false;scene.fog=null;frameModuleEditor(pose,wide,type);controls.enabled=false;syncPlaybackControls(true);updateDraftBar();
    document.querySelector('.scene-overlay span:first-child').textContent=id+' · 半透明預覽';
  },
  endEditing(wide){
    scene.fog=factoryFog;camera.far=250;camera.updateProjectionMatrix();
    if(wide) enterGlobalView();
    controls.enabled=globalButton.getAttribute('aria-pressed')==='true';syncPlaybackControls(false);updateDraftBar();
    document.querySelector('.scene-overlay span:first-child').textContent='點擊機台物件看機內 · 拖曳旋轉 · 滾輪縮放';
    updatePanel(sceneState());
  },
  commit:editModule,
  canTrial(row){
    if(!sim.stats||changes.length||previewLocked())return false;
    if(groupOf(row)==='rail')return true;
    if(groupOf(row)==='robot')return Boolean(armTrials[row.id]);
    return Boolean(processSpans[row.id]?.length);
  },
  trial(row){
    if(previewLocked())return;
    if(groupOf(row)==='rail'){
      enterGlobalView();playback.seek(0);playback.play();return;
    }
    trialPicker.value=row.id;syncPlaybackControls();$('cnc-shell-demo').click();
  }
});
markDiff();updateDraftBar();updatePanel(sceneState());enterGlobalView();
if(!CAPTURE_PAGE)requestAnimationFrame(frame); // 取像頁只拍辨識截圖，不畫主畫面
// Hermes 的寫入工具（P2-4）跟資源面板一樣只改草稿，版號加一；套用仍由使用者按。
// 布局改動排進動畫隊伍：工具結果已經送回，畫面依序播出每個模組的改動（P2-6）
function editByHermes(change,purchase=[]){
  const before=plan.draft.layout;
  plan=editDraft(plan,change,{purchase});applyProblems=[];savePlan();
  if(change.layout&&modelsReady)layoutPreview.play(layoutDiff(before,plan.draft.layout),()=>redraw());else redraw();
}
// 工具讀的草稿帶著規劃起點（正式布局），compare_options 的改動數以它為基準（P2-7）
// 三單連續展示中多帶 showcase：compare_options 先剔掉留著當單用不到機型的方案（展示限定）
const toolDraft=()=>({...plan.draft,base:plan.applied.layout,...(showcase?.running()&&{showcase:true})});
// 方案表：選用的方案跟 Hermes 的寫入一樣播動畫、版號加一；有增購的方案在表上先確認庫存變更
optionTable=mountOptionTable({getDraft:()=>plan.draft,onPick(change,purchase){
  editByHermes(change,purchase);
  if(document.body.dataset.view==='B'&&!showcase?.running())window.scrollTo(0,0);
}});
// 唯讀分析（P5-4）：停線面板與看板的「請 Hermes 分析」經面板的 analysis 送出；按鈕狀態跟著連線與忙碌重畫
let repaintAnalysis=()=>{};
const replicaStatus=new Map(); // /production/status 回的履歷同步狀態，依批次；沒有批次時的總狀態放 ''
const hermesPanel=mountHermesPanel({enabled:SERVICES&&!CAPTURE_PAGE,fetch:control?.fetch,queueControl:DEV,draft:toolDraft,commit:editByHermes,compared:optionTable.show,
  onSettled:outcome=>{showcase?.settled(outcome.request,outcome);updateDraftBar();},
  sync:body=>productionApi.sync(body),statusOf:runId=>replicaStatus.get(runId),
  current:()=>replicaStatus.get(boardView()?.run.id??''),onChange:()=>repaintAnalysis()});
hermes=hermesPanel?.session??null;
const analysis=hermesPanel?.analysis??null;
// 開發用：不經 Hermes，用同一條寫回路徑跑工具（P2-6 錄動畫、P2-8 代替 Hermes 跑三單）
function agentTool(name,args={}){const out=runTool(name,toolDraft(),args);
  if(out.change)editByHermes(out.change);if(out.comparison)optionTable.show(out.comparison);return out;}
// latency：各批的更新延遲樣本與摘要；gantt：目前甘特圖的數量（瀏覽器驗收用）
// exportRound：匯出這一輪三單展示的驗收紀錄；injectStale(舊批)：對舊批注入遲到回應（P4-5）
if(DEV)window.agentFactory={tool:agentTool,exportRound,injectStale:runId=>production.injectStale(runId),
  latency:()=>({samples:Object.fromEntries(paintLog.samples),summary:Object.fromEntries([...paintLog.samples].map(([id,v])=>[id,latencySummary(v)]))}),
  gantt:()=>ganttNow&&{heading:ganttNow.heading,...ganttCounts(ganttNow)}};

// 三單連續展示（P2-8）：流程與計時在 changeover.js，這裡接上草稿、方案表、回放與規劃者
const plannerSelect=$('showcase-planner'),PLANNER_KEY='agentFactory.planner.v1';
plannerSelect.hidden=!DEV;
try{plannerSelect.value=sessionStorage.getItem(PLANNER_KEY)||'hermes';}catch{}
const plannerKind=()=>DEV?plannerSelect.value:'hermes';
const plannerName=()=>plannerKind()==='script'?'工具腳本':'Hermes ';
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
// 工具腳本代替 Hermes：依序呼叫工具（每個間隔一下，看得到逐步改動），跑完回報答完
let scriptRequest=null; // 正在跑的工具腳本：跑完、或展示離開這一單的規劃（暫停、停止）就停
function runScript(orderId){
  const request='script-'+crypto.randomUUID();scriptRequest=request;
  const current=()=>showcase.state?.request===request&&showcase.state.phase==='planning';
  (async()=>{
    try{for(const [name,args] of SHOWCASE_SCRIPTS[orderId]){
      await sleep(700);
      if(!current())return;
      const out=agentTool(name,args);
      if(!out.ok)return showcase.settled(request,{phase:'error',error:out.text.split('\n')[0]});
    }}finally{if(scriptRequest===request){scriptRequest=null;updateDraftBar();}}
    showcase.settled(request,{phase:'done'});
  })();
  return {request};
}
function askHermes(index){
  if(!hermes)return {error:'靜態版沒有 Hermes 連線，三單連續展示要在本機用 npm run dev 開啟'};
  const request=hermes.send(planningMessage(index));
  return request?{request}:{error:'Hermes 還在處理上一個請求，等它結束（或按 Hermes 面板的停止）再按「重新規劃」'};
}
// 看板與甘特圖都在看這一批（沒有切去回看別批）：三單展示「套用至可生產」的最後一項（P4-5）
const screensOn=runId=>!viewedRun&&boardView()?.run.id===runId&&Boolean(ganttNow?.heading.includes(runId));
// 切到新批那一刻各畫面的狀態（11.5.2 兩次切單；evidence.js 的 switchProblems 核對）
function switchCheck(){
  const batch=production.batch,run=batch.run,view=boardView(),pip=$('vision-pip-img').getAttribute('src');
  return {runId:run.id,orderId:run.orderId,revision:batch.state.revision,quantity:ORDERS[run.orderId].quantity,
    stations:Object.keys(batchRun(run,1).config.stations),
    cameras:{runId:production.cameras?.runId??null,ready:production.cameras?.ready===true,stations:captureRig.bound},
    mes:{published:batch.state.published},
    board:{runId:view?.run.id??null,orderId:view?.run.orderId??null,revision:view?.state.revision??null,done:view?.state.done.length??null,
      recognitions:view?Object.values(view.state.counts.recognition).reduce((a,n)=>a+n,0):null},
    gantt:{heading:ganttNow?.heading??null,revision:ganttNow?.revision??null,actual:ganttNow?ganttCounts(ganttNow).actual:null},
    pip:{stale:pip&&!pip.includes(run.id)?1:0}};
}
// 匯出這一輪（P4-5）：瀏覽器這半邊是計時、換線紀錄、切單核對、遲到回應與更新延遲樣本，
// dev server 補上批次帳、MES 實績、布局與庫存清冊，寫進 .local/evidence/{展示 ID}/
async function exportRound(){
  const st=showcase.state;
  if(!st)return {ok:false,code:'no_showcase',message:'還沒開始三單展示'};
  const records=st.records.filter(Boolean),runs=new Set(records.map(r=>r.runId).filter(Boolean));
  const start=st.timeline.find(m=>m.point==='batch_done'&&m.request===showcase.key(0))?.at;
  const body={id:st.id,phase:st.phase,startedAt:start?new Date(start).toISOString():null,userAgent:navigator.userAgent,
    settings:{planner:plannerName().trim(),rate:Number($('speed-select').value)},
    changeovers:records.map(r=>({...r,times:showcase.times(r.index),
      hermes:hermes&&r.request&&!r.request.startsWith('script-')?planTimes(hermes.state.timeline,r.request):null})),
    latency:{samples:Object.fromEntries([...paintLog.samples].filter(([id])=>runs.has(id)))}};
  try{
    const res=await fetch(`/evidence/rounds/${st.id}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    return await res.json();
  }catch(error){return {ok:false,code:'offline',message:error.message};}
}
const showcaseHost={
  beginOrder(orderId,{reset}){
    moduleEditor.cancel();layoutPreview.finish();
    plan=switchOrder(plan,orderId,reset?{resources:defaultResources()}:{});applyProblems=[];savePlan();redraw();setEditMode(false);
  },
  ask:(orderId,index)=>plannerKind()==='script'?runScript(orderId):askHermes(index),
  pick:index=>optionTable.pick(index),
  status(){
    const comparison=optionTable.comparison;
    return {dirty:changes.length>0,problems:applyProblems.length?applyProblems:changes.length?preview.problems:[],
      busy:layoutPreview.busy||Boolean(moduleEditor?.editing),planning:Boolean(hermes?.active()||scriptRequest),
      draft:plan.draft,appliedOrder:plan.applied.orderId,
      batch:production?.batch?{id:production.batch.run.id,orderId:production.batch.run.orderId,
        status:production.batch.state.status,published:production.batch.state.published,
        cameras:production.cameras?.runId===production.batch.run.id&&production.cameras.ready===true,
        screens:screensOn(production.batch.run.id)}:null,
      comparison:comparison&&{...comparison,fresh:comparison.planId===planId(plan.draft)}};
  },
  produce(){produceNext=true;},
  ready(request){if(!request.startsWith('script-'))hermes?.markReady(request);},
  switchCheck,
  injectStale:DEV?runId=>production.injectStale(runId):null,
};
showcase=createShowcase({storage:sessionStorage,host:showcaseHost,onChange:()=>{syncShowcaseControls();updateDraftBar();showcasePanel?.render();}});
showcasePanel=mountShowcasePanel({showcase,planner:plannerName,
  batch:()=>production?.batch&&{id:production.batch.run.id,status:production.batch.state.status},
  hermesTimes:request=>hermes&&!request.startsWith('script-')?planTimes(hermes.state.timeline,request):null});
function syncShowcaseControls(){
  const running=showcase.running();
  orderSelect.disabled=running;plannerSelect.disabled=running;
  $('showcase-start').disabled=running||!DEV||!LOCAL_DRIVER;
  $('showcase-start').title=!DEV?'靜態版沒有 Hermes 連線':LOCAL_DRIVER?'':'這個分頁是唯讀';
}
$('showcase-start').addEventListener('click',()=>{
  if(changes.length&&!confirm('草稿還有未套用的改動，開始展示會捨棄它們。要開始嗎？'))return;
  showcase.start();
});
$('showcase-retry').addEventListener('click',()=>showcase.retry());
$('showcase-export').hidden=!DEV;
// 三單連續展示會搶先排隊、代替使用者開始生產，私有服務不提供（P7-2）
$('showcase-start').hidden=SERVICES&&!DEV;
$('showcase-export').addEventListener('click',async()=>{
  const button=$('showcase-export'),note=$('showcase-export-note');
  button.disabled=true;note.textContent='匯出中…';
  const out=await exportRound();
  button.disabled=false;
  note.textContent=out.ok?`已寫入 ${out.dir}：${out.pass?'全部通過':`${out.verdicts.filter(v=>!v.pass).length} 項沒過`}`:`匯出失敗：${out.message??out.code}`;
});
$('showcase-stop').addEventListener('click',()=>showcase.stop());
plannerSelect.addEventListener('change',()=>{try{sessionStorage.setItem(PLANNER_KEY,plannerSelect.value);}catch{}});
// 使用者換單：選單或匯入的工單。回 false 是使用者取消
function chooseOrder(orderId,workOrder=null){
  const edited=draftChanges(plan).some(c=>!/^(訂單|工單) /.test(c));
  if(edited&&!confirm('草稿還有未套用的改動，換單會捨棄它們。要換嗎？')){orderSelect.value=plan.draft.orderId;return false;}
  moduleEditor.cancel();layoutPreview.finish();
  plan=switchOrder(plan,orderId,{workOrder});applyProblems=[];savePlan();redraw();setEditMode(false);
}
orderSelect.addEventListener('change',()=>chooseOrder(orderSelect.value));
workOrderPanel=mountWorkOrderPanel({current:()=>plan.draft.workOrder,block:()=>showcase.running()?'三單展示中不能換單':null,
  onUse:w=>chooseOrder(w.orderId,w)});
syncShowcaseControls();
// 重新整理後接回展示：Hermes 的請求在重整前就結束了就補看結果；工具腳本會被重整打斷，暫停讓使用者重來
{
  const st=showcase.state;
  if(st?.phase==='planning'&&!st.settled){
    if(st.request?.startsWith('script-'))showcase.pause('重新整理打斷了工具腳本，按「重新規劃」重來這一單');
    else showcase.resume(hermes?.outcome(st.request)??null);
  }
  showcasePanel.render();
}

// 正式批次（P3-3）：驅動端每次狀態變了就來這裡。3D 要不要換成播批次（開始生產、停線、完成後回看）由 sceneSource 決定，
// 換了才重畫；重畫只換場景，不碰批次的時鐘（CR-08）
productionBar=mountProductionBar({production,canCreate:()=>planApply.createBlock(live),create:()=>createBatch(false),reviewing:()=>Boolean(sceneBatch),
  control,onTake:()=>control.take(),onPick:pickHistory,scenarios:SERVICES&&!DEV?()=>[]:scenarioOptions,scenario:()=>scenarioName,onScenario:pickScenario});
// 監控子畫面（P4-4，D3）：機內監視時，右下角是這台機台在 3D 正在播的批次裡最近一次送去辨識的截圖與框。
// 換批後新批還沒辨識，子畫面就是空的，不會留舊批的圖
visionPip=mountVisionPip({model:()=>production&&monitorMode&&monitorView==='inside'&&sceneBatch
  ?overlayModel(production.batch,monitorTargetSelect.value,production.wait?.recognizing):null});
// 停線面板（P3-5）：停線時才出現，處置按鈕問驅動端的 dispositions
const stopPanel=production?mountStopPanel({production,analysis}):null;
const paintLog=createPaintLog();
// 看板（P3-4）：工件履歷、辨識統計、MES 連線。MES 連線讀 /production/status，批次帳有變動時最多每秒讀一次
let mesStatus=null,mesPolled=-Infinity;
const productionBoard=mountProductionBoard({getView:boardView,mesStatus:()=>mesStatus,analysis,
  hermesStatus:()=>replicaStatus.get(boardView()?.run.id??'')??null,historical:()=>Boolean(viewedRun),
  offline:productionApi?null:'靜態版沒有生產服務：工件履歷、辨識與 MES 只在本機 npm run dev 時有。'});
productionBoard.render();
repaintAnalysis=()=>{stopPanel?.render();renderBoard();};
// 同一個回覆帶看板這一批的履歷同步狀態（P5-3）；補送在背景跑，所以沒有新事件也每 2 秒讀一次
function pollMes(){
  if(!productionApi||CAPTURE_PAGE||performance.now()-mesPolled<1000)return;
  mesPolled=performance.now();
  const runId=boardView()?.run.id??'';
  productionApi.status(runId).then(reply=>{
    const before=JSON.stringify([mesStatus,replicaStatus.get(runId)]),ahead=String(replicaStatus.get(runId)?.remote_ahead_runs);
    mesStatus=reply.ok?{adapter:reply.adapter,lastSyncAt:reply.lastSyncAt,pending:reply.pending}:null;
    if(reply.hermes)replicaStatus.set(runId,reply.hermes);else replicaStatus.delete(runId);
    if(JSON.stringify([mesStatus,replicaStatus.get(runId)])!==before){renderBoard();stopPanel?.render();}
    // 自由履歷查詢看遠端超前的批次清單：清單變了才重畫 Hermes 面板（整串對話重建，不跟著每次同步進度重畫）
    if(String(replicaStatus.get(runId)?.remote_ahead_runs)!==ahead)hermesPanel?.render();
  });
}
// 歷史批次：選了別批，看板與甘特圖切到那一批；選回目前或清掉就回到目前
async function pickHistory(id){
  const reply=id&&id!==production.batch?.run.id?await productionApi.get(id):null;
  viewedRun=reply?.ok?reply:null;
  renderBoard();
}
let boardSignature='';
function renderBoard(){
  renderGantt();
  const view=boardView();
  productionBoard.render(view&&FINAL.has(view.state.status)?latencySummary(paintLog.samples.get(view.run.id)??[]):null);
  renderProductionDashboard(sceneState());
}
function syncProduction(){
  // 伺服器推進時倍率以伺服器為準
  if(production.rate)$('speed-select').value=String(production.rate);
  else production.clock.rate=Number($('speed-select').value);
  productionBar.render();
  stopPanel?.render();
  if(!modelsReady)return; // 模型還沒載入時不能換場景；載入完會再來一次
  const received=performance.now(),batch=production.batch,signature=viewSignature(batch);
  if(production.locked()&&editMode){moduleEditor.cancel();setEditMode(false);}
  if(modelsReady)editButton.disabled=production.locked();
  const next=sceneSource(),shown=next&&batchRun(production.batch.run,liveRevision()).run;
  if(next!==sceneBatch||(next&&sim!==shown))redraw();
  else{syncPlaybackControls();updateDraftBar();}
  if(signature!==boardSignature){
    // 同一批的後續變動才算一筆；開頁接回或換批不算
    const same=batch&&boardSignature.startsWith(batch.run.id+':');
    boardSignature=signature;
    renderBoard();
    pollMes();
    // 下一幀就更新目前頁面，不等 updatePanel 的 110 毫秒間隔；3D 本來就每幀畫
    lastPanel=-Infinity;
    // 批次結束那一筆記完後再畫一次，看板的延遲摘要才算到最後一筆
    if(batch)paintLog.track(batch,{received,sample:same,done(){if(same&&!LIVE.has(batch.state.status))renderBoard();}});
  }
  showcase?.tick();
}
workspace=mountWorkspace({
  resize(){resize();lastPanel=-Infinity;},
  getDraft:()=>showcase.running()||moduleEditor.editing||!modelsReady?null:toolDraft(),
  onCompare:optionTable.show,
  onInspect(id){if(!moduleEditor.editing)openMachineInterior(id);},
  onEdit(){if(!editButton.disabled&&!editMode)setEditMode(true);},
  readScene:(state=sceneState())=>({
    config,layout,sim,state,view:boardView(),historical:Boolean(viewedRun),
    recognizing:sceneBatch&&!viewedRun?production.wait?.recognizing:null,
    resources:sceneBatch?production.batch.run.resources:plan.draft.resources,
    canEdit:!editButton.disabled, canInspect:!moduleEditor.editing,
  }),
});
if(CAPTURE_PAGE)mountCapturePage({production,capture:captureGate,ready:sceneLoaded.promise.then(()=>{
  if(!modelsReady||!cncShellReady)throw new Error('3D 模型載入失敗');})});
else{
  production?.restore();
  pollMes();
  if(productionApi)setInterval(pollMes,2000);
}
