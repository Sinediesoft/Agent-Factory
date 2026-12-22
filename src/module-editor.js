import * as THREE from 'three';
import {catalog,groupOf,inspectModule,nextModule,placementTargets} from './factory-layout.js';
import {yawOf,quarter} from './rail-modules.js';

const $=id=>document.getElementById(id);
const dragType='application/x-agent-factory-module';
const tones={blocked:0xff758a,ready:0x74edaa,preview:0xffcb56};
const familyNames={machine:'FANUC',robot:'FANUC',rail:'共軌組件',fixture:'共軌設備'};

function cardFor(type,spec){
  const card=document.createElement('button');card.type='button';card.className='module-card';
  card.id=type==='wire'?'wire-card':'card-'+type;card.dataset.type=type;
  card.disabled=true;card.setAttribute('aria-keyshortcuts',spec.key);
  card.setAttribute('aria-label',spec.label+'，快捷鍵 '+spec.key);card.title=spec.label+' · '+spec.key;
  const art=document.createElement('span');art.className='card-portrait';
  const image=document.createElement('img');image.alt='';image.draggable=false;
  image.src=import.meta.env.BASE_URL+(type==='wire'?'wire-01-icon.webp':'module-icons/'+(spec.model??type)+'.webp');
  const key=document.createElement('kbd');key.textContent=spec.key;art.append(image,key);
  const caption=document.createElement('span');caption.className='card-caption';caption.textContent=spec.label;
  card.append(art,caption);return card;
}
function marker(label){
  const canvas=document.createElement('canvas');canvas.width=260;canvas.height=60;
  const ctx=canvas.getContext('2d');ctx.fillStyle='#162426';ctx.fillRect(0,0,260,60);
  ctx.strokeStyle='#edbe60';ctx.lineWidth=4;ctx.strokeRect(2,2,256,56);ctx.fillStyle='#fff';ctx.font='bold 26px monospace';
  ctx.textAlign='center';ctx.textBaseline='middle';ctx.fillText(label,130,31,245);
  const texture=new THREE.CanvasTexture(canvas);texture.colorSpace=THREE.SRGBColorSpace;
  const sprite=new THREE.Sprite(new THREE.SpriteMaterial({map:texture,depthTest:false,toneMapped:false}));
  sprite.scale.set(3.3,.76,1);sprite.renderOrder=3;return sprite;
}
export function createModuleEditor({canvas,camera,modelRoot,getLayout,getFloor,getConfig,getObject,getTemplate,beginEditing,frameEditor,endEditing,commit,trial,canTrial}){
  const layer=new THREE.Group(),ghost=new THREE.Group(),marks=new THREE.Group();
  layer.userData.layoutOverlay=true;layer.visible=false;modelRoot.add(layer);layer.add(ghost,marks);
  const jointMarker=new THREE.Mesh(new THREE.RingGeometry(.54,.69,28),
    new THREE.MeshBasicMaterial({depthTest:false,toneMapped:false}));
  jointMarker.rotation.x=-Math.PI/2;jointMarker.renderOrder=3;layer.add(jointMarker);
  const material=new THREE.MeshStandardMaterial({transparent:true,opacity:.48,emissiveIntensity:.25,depthWrite:false,roughness:.67});
  const picker=$('wire-instance'),tools=$('wire-tools'),status=$('wire-status'),joint=$('joint-target'),cards=new Map();
  const angles=[...tools.querySelectorAll('[data-turn]')],quick=[...tools.querySelectorAll('[data-socket]')];
  const ray=new THREE.Raycaster(),plane=new THREE.Plane(new THREE.Vector3(0,1,0),0),uv=new THREE.Vector2(),hit=new THREE.Vector3();
  const selected={};let type='wire',ready=false,active=false,row=null,draft=null,oriented=false,following=false,wide=false,capture=null;
  let targets=[],arrow=null,outline=null,figure=null,result=null;
  for(const [k,spec] of Object.entries(catalog)){const c=cardFor(k,spec);$('module-cards').append(c);cards.set(k,c);}
  function syncCards(){for(const c of cards.values()){c.disabled=!(ready&&active);c.draggable=ready&&active;}}
  function message(text,tone=''){
    if(status.textContent!==text)status.textContent=text;
    status.dataset.tone=tone;
  }
  function display(p){
    $('wire-position').textContent=p?'X '+p.x.toFixed(2)+' · Z '+p.z.toFixed(2)+' m · '+p.turn*90+'°':'';
    $('wire-dial').style.setProperty('--orientation',(p?.turn??0)*90+'deg');
  }
  function rowForPicker(){return getLayout().modules.find(r=>r.id===picker.value);}
  function catalogState(){
    const spec=catalog[type];
    $('catalog-brand').textContent=familyNames[spec.group];
    document.querySelectorAll('[data-family]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.family===spec.group)));
    for(const [key,c] of cards){
      c.hidden=catalog[key].group!==spec.group;c.setAttribute('aria-pressed',String(key===type));
    }
    $('placement-title').textContent=(row?.id??rowForPicker()?.id??spec.label)+' 定位';
  }
  function fillPicker(id){
    const entries=getLayout().modules.filter(r=>r.type===type);
    const available=entries.some(r=>r.id===id);
    const choice=available||id==='new'?id:catalog[type].group==='rail'?'new':entries[0]?.id??'new';
    picker.replaceChildren(...entries.map(r=>new Option(r.id,r.id)),new Option('＋ 新增'+catalog[type].label,'new'));
    picker.value=choice;selected[type]=choice;
  }
  function standby(){
    const unit=rowForPicker(),c=getConfig(),spec=catalog[type];catalogState();display(unit?.pose);
    $('wire-trial').textContent=spec.group==='rail'?'▷ 回放布局':spec.group==='robot'?'▷ 試播手臂':'▷ 試播上下料';
    $('wire-trial').disabled=!ready||!unit||!canTrial(unit);
    if(!ready)return;
    if(!active){message('按 3D 畫面上方的「編輯」進入產線佈置。');return;}
    if(!unit){message('拖入場景或按 '+spec.key+'，新增'+spec.label+'。');return;}
    if(spec.group==='rail'){
      const attached=c.layoutRails.find(r=>r.id===unit.id);
      message(unit.id+' 已部署 · '+(attached?.stop?'停靠位 '+attached.stop.code:'軌道組件')+(c.layoutIssues.length?'。'+c.layoutIssues.join('、'):'。'),'ready');
    }else{
      const socket=spec.group==='robot'?c.armPlacements[unit.id]?.socket:spec.group==='fixture'?c.fixtures[unit.id]?.docks.join(' 與 '):c.stations[unit.id]?.socket;
      const state=socket?'停靠位 '+socket:'尚未接軌';
      const detail=spec.group==='robot'&&!c.armStart[unit.id]?' · 手臂待接軌':type==='wire'&&c.activeWire?' · 工單線割站為 '+c.activeWire:'';
      message(unit.id+' 已部署 · '+state+detail+'。',socket?'ready':'');
    }
  }
  function clearMarks(){for(const m of [...marks.children]){marks.remove(m);m.material.map.dispose();m.material.dispose();}}
  function refreshTargets(){
    targets=placementTargets(getLayout(),row,draft.turn,getFloor());
    joint.replaceChildren(...targets.map(t=>new Option(t.label+(groupOf(row)==='rail'?'':' · '+t.pose.turn*90+'°')+(t.occupied?' · '+t.occupied:''),t.id)));
    if(!targets.length)joint.add(new Option('此朝向無可用接面',''));
    $('locate-joint').disabled=!targets.length;
    for(const b of quick)b.hidden=type!=='wire';
    clearMarks();
    // Show only unoccupied nearby bays plus the two original WIRE shortcuts.
    if(groupOf(row)!=='rail'){
      for(const t of targets.filter(t=>!t.occupied&&(type!=='wire'||['A','B'].includes(t.id))).slice(0,10)){
        const sprite=marker(t.id+' '+t.pose.turn*90+'°');sprite.position.set(t.pose.x,4.65,t.pose.z);marks.add(sprite);
      }
    }
  }
  function refresh(){
    if(!draft)return;
    result=inspectModule(getLayout(),row,draft,getFloor());
    const p=result.pose,tone=!result.valid?'blocked':oriented&&result.kind!=='free'?'ready':'preview';
    material.color.setHex(tones[tone]);material.emissive.setHex(tones[tone]);arrow.setColor(tones[tone]);outline.material.color.setHex(tones[tone]);
    ghost.position.set(p.x,0,p.z);
    let yaw=p.turn*Math.PI/2;
    if(groupOf(row)==='robot'&&result.socket){yaw=yawOf(result.socket.dir);if(quarter(yaw)!==p.turn)yaw+=Math.PI;}
    ghost.rotation.y=yaw;
    const contact=result.joint??result.socket?.p;
    jointMarker.visible=Boolean(contact);
    if(contact){jointMarker.position.set(contact[0],.28,contact[1]);jointMarker.material.color.setHex(tones[tone]);}
    const original=getObject(row.id);
    if(original)original.visible=Math.hypot(original.position.x-p.x,original.position.z-p.z)>.035;
    for(const a of angles)a.setAttribute('aria-pressed',String(oriented&&Number(a.dataset.turn)===draft.turn));
    $('wire-confirm').disabled=!oriented||!result.valid;
    message(row.id+' · '+(!result.valid?result.message:!oriented?'請選擇朝向，再確認部署。':result.message+'。等待確認。'),tone);
    display(p);
  }
  function releaseGhost(){
    if(figure){figure.traverse(n=>{if(n.isInstancedMesh)n.dispose();});ghost.remove(figure);figure=null;}
    if(outline){ghost.remove(outline);outline.geometry.dispose();outline.material.dispose();outline=null;}
    if(arrow){ghost.remove(arrow);arrow.line.material.dispose();arrow.cone.material.dispose();arrow=null;}
    clearMarks();
  }
  function finish(id){
    if(!draft)return;
    const original=getObject(row.id);if(original)original.visible=true;
    draft=null;row=null;result=null;following=false;capture=null;layer.visible=false;tools.hidden=true;releaseGhost();
    canvas.parentElement.classList.remove('is-placing');
    fillPicker(id??selected[type]);endEditing(wide);standby();
  }
  function select(k){
    if(type!==k){finish();type=k;fillPicker(selected[k]);}
    catalogState();cards.get(k).closest('details').open=true;
  }
  function start(k=type){
    if(!ready||!active)return false;
    select(k);if(draft)return true;
    const existing=rowForPicker(),candidate=existing??nextModule(getLayout(),type);
    let pose={...candidate.pose};
    if(!existing){
      const options=placementTargets(getLayout(),candidate,pose.turn,getFloor());
      const best=options.find(t=>!t.occupied&&inspectModule(getLayout(),candidate,t.pose,getFloor()).valid);
      pose=best?{...best.pose}:{x:27,z:15,turn:0};
    }
    wide=groupOf(candidate)==='rail';
    beginEditing(pose,candidate.id,wide,type);
    row=candidate;draft=pose;oriented=false;following=true;capture=null;
    figure=getTemplate(candidate).clone(true);
    figure.position.set(0,0,0);figure.rotation.set(0,0,0);figure.visible=true;
    figure.traverse(n=>{if(n.isMesh){n.material=material;n.castShadow=false;n.receiveShadow=false;}});
    if(groupOf(row)==='robot'){
      for(const name of ['ToolRough','ToolProtect']){const tool=figure.getObjectByName(name);if(tool)tool.visible=false;}
    }
    const bounds=new THREE.Box3().setFromObject(figure),min=bounds.min,max=bounds.max;
    ghost.add(figure);
    const points=[[min.x,min.z],[max.x,min.z],[max.x,max.z],[min.x,max.z]].map(([x,z])=>new THREE.Vector3(x,.045,z));
    outline=new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(points),new THREE.LineBasicMaterial({toneMapped:false}));
    const heading=groupOf(row)==='robot'?new THREE.Vector3(1,0,0):new THREE.Vector3(0,0,groupOf(row)==='rail'?-1:1);
    arrow=new THREE.ArrowHelper(heading,new THREE.Vector3(0,.31,0),Math.max(2,Math.min(3.3,max.z-min.z)),tones.preview,.48,.32);
    ghost.add(outline,arrow);layer.visible=true;tools.hidden=false;
    $('wire-view').textContent=wide?'看模組':'看全廠';
    $('wire-trial').disabled=true;canvas.parentElement.classList.add('is-placing');
    refreshTargets();refresh();catalogState();return true;
  }
  function turn(t){draft.turn=t;oriented=true;following=false;refreshTargets();refresh();canvas.focus({preventScroll:true});}
  function locate(id){
    const target=targets.find(t=>t.id===id);if(!target)return;
    draft.x=target.pose.x;draft.z=target.pose.z;following=false;
    if(!wide)frameEditor(draft,false,type);refresh();canvas.focus({preventScroll:true});
  }
  function confirm(){
    if(!draft||!oriented||!result?.valid)return;
    const id=row.id;
    try{commit(row,draft);}catch(error){message('布局無法套用。'+error.message,'blocked');return;}
    finish(id);canvas.focus({preventScroll:true});
  }
  function placeAt(e){
    const rect=canvas.getBoundingClientRect();
    if(!draft||e.clientX<rect.left||e.clientX>rect.right||e.clientY<rect.top||e.clientY>rect.bottom)return false;
    uv.set(2*(e.clientX-rect.left)/rect.width-1,1-2*(e.clientY-rect.top)/rect.height);
    camera.updateMatrixWorld();ray.setFromCamera(uv,camera);if(!ray.ray.intersectPlane(plane,hit))return false;
    modelRoot.worldToLocal(hit);draft.x=hit.x;draft.z=hit.z;refresh();return true;
  }
  for(const button of document.querySelectorAll('[data-family]'))button.addEventListener('click',()=>{
    const k=Object.keys(catalog).find(k=>catalog[k].group===button.dataset.family);
    if(catalog[type].group!==button.dataset.family){select(k);standby();}
  });
  picker.addEventListener('change',()=>{
    const choice=picker.value,wasEditing=!!draft;if(draft)finish(choice);fillPicker(choice);
    if(wasEditing||choice==='new'){if(start())canvas.focus({preventScroll:true});}else standby();
  });
  for(const [k,card] of cards){
    card.addEventListener('click',()=>{if(start(k))canvas.focus({preventScroll:true});});
    card.addEventListener('dragstart',e=>{
      if(!start(k)){e.preventDefault();return;}e.dataTransfer.setData(dragType,k);e.dataTransfer.effectAllowed='move';
    });
    // A vertical swipe scrolls the palette. A sideways drag carries the card onto the scene.
    let touch=null;
    card.addEventListener('pointerdown',e=>{
      if(e.pointerType!=='mouse'&&e.isPrimary)touch={id:e.pointerId,x:e.clientX,y:e.clientY,dragging:false};
    });
    card.addEventListener('pointermove',e=>{
      if(touch?.id!==e.pointerId)return;
      if(!touch.dragging){
        const dx=Math.abs(e.clientX-touch.x),dy=Math.abs(e.clientY-touch.y);
        if(dx<6||dx<dy||!start(k))return;
        touch.dragging=true;following=false;capture=e.pointerId;card.setPointerCapture(capture);
      }
      placeAt(e);
    });
    card.addEventListener('pointerup',e=>{
      if(touch?.id!==e.pointerId)return;
      if(touch.dragging){following=!placeAt(e);capture=null;canvas.focus({preventScroll:true});}
      touch=null;
    });
    card.addEventListener('pointercancel',()=>{touch=null;capture=null;});
    card.addEventListener('lostpointercapture',e=>{if(capture===e.pointerId)capture=null;touch=null;});
  }
  canvas.addEventListener('dragover',e=>{if(draft&&e.dataTransfer.types.includes(dragType)){e.preventDefault();e.dataTransfer.dropEffect='move';placeAt(e);}});
  canvas.addEventListener('drop',e=>{if(draft&&e.dataTransfer.types.includes(dragType)){e.preventDefault();placeAt(e);following=false;canvas.focus({preventScroll:true});}});
  canvas.addEventListener('pointerdown',e=>{if(!draft||e.button!==0||!e.isPrimary)return;e.preventDefault();capture=e.pointerId;canvas.setPointerCapture(capture);following=false;canvas.focus({preventScroll:true});placeAt(e);});
  canvas.addEventListener('pointermove',e=>{if(draft&&(capture===e.pointerId||following&&e.pointerType==='mouse'))placeAt(e);});
  canvas.addEventListener('pointerup',e=>{if(capture===e.pointerId){placeAt(e);capture=null;following=false;}});
  canvas.addEventListener('lostpointercapture',e=>{if(capture===e.pointerId)capture=null;});
  for(const a of angles)a.addEventListener('click',()=>turn(Number(a.dataset.turn)));
  for(const b of quick)b.addEventListener('click',()=>locate(b.dataset.socket));
  $('locate-joint').addEventListener('click',()=>locate(joint.value));
  $('wire-confirm').addEventListener('click',confirm);
  $('wire-cancel').addEventListener('click',()=>{finish();canvas.focus({preventScroll:true});});
  $('wire-view').addEventListener('click',()=>{wide=!wide;following=false;frameEditor(draft,wide,type);$('wire-view').textContent=wide?'看模組':'看全廠';canvas.focus({preventScroll:true});});
  $('wire-trial').addEventListener('click',()=>{const row=rowForPicker();if(row){trial(row);standby();}});
  document.addEventListener('keydown',e=>{
    if(canvas.closest('[hidden]'))return;
    if(e.ctrlKey||e.altKey||e.metaKey||e.isComposing||e.target.closest('input,select,textarea,[contenteditable="true"]'))return;
    const key=e.key.toUpperCase(),k=Object.keys(catalog).find(k=>catalog[k].key===key);
    if(k&&!e.repeat){if(!start(k))return;cards.get(k).scrollIntoView({block:'nearest'});canvas.focus({preventScroll:true});}
    else if(!draft)return;
    else if(key==='ESCAPE'){finish();canvas.focus({preventScroll:true});}
    else if(key==='R'&&!e.repeat)turn((draft.turn+(e.shiftKey?3:1))%4);
    else if(key==='ENTER'&&!e.repeat&&!e.target.closest('button,a,summary'))confirm();
    else if(['ARROWLEFT','ARROWRIGHT','ARROWUP','ARROWDOWN'].includes(key)){
      const step=e.shiftKey?1:.25;draft.x+=key==='ARROWLEFT'?-step:key==='ARROWRIGHT'?step:0;draft.z+=key==='ARROWUP'?-step:key==='ARROWDOWN'?step:0;following=false;refresh();
    }else return;
    e.preventDefault();
  });
  fillPicker(getConfig().activeWire);catalogState();
  return {get editing(){return !!draft;},get editedId(){return row?.id;},cancel:finish,refresh,
    // 布局在編輯器外換掉（套用、捨棄）：重列配置對象、重寫狀態列
    sync(){if(!draft){fillPicker(selected[type]);standby();}},
    reframe(){if(draft)frameEditor(draft,wide,type);},
    enable(){ready=true;picker.disabled=false;syncCards();standby();},
    // 「編輯」開關：關著時型錄、快捷鍵與拖入都不能用
    setActive(on){active=on;if(!on)finish();syncCards();standby();},
    unavailable(){message('模組載入失敗，請重新整理。','blocked');}};
}
