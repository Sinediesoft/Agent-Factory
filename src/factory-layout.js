import {DEMO,ORDERS,demoPrices,factoryFloor} from './config.js';
import {fixedEquipment,loadingLane,moduleBase,nearestSide,overlaps,railCrosses,restoreWireLayout,wireBounds} from './wire-layout.js';
import {at,dist,initialRails,placedRail,pointKey,quarter,railLegs,railShapes,rotate,yawOf} from './rail-modules.js';
import {buildRailNetwork} from './rail-network.js';

export const factoryLayoutKey='agentFactory.module-layout.v2';
const station=(label,key,source,stage,prefix,model)=>({group:'machine',label,key,source,stage,prefix,model});
const rail=(label,key,prefix)=>({group:'rail',label,key,prefix});
export const catalog={
  wire:station('線切割機','W','WIRE-01','WIRE','WIRE-','wire'),
  rough:station('CNC 粗加工','C','CNC-L01','ROUGH','CNC-ROUGH-','cnc'),
  feature:station('CNC 特徵加工','F','CNC-R02','R02','CNC-FEAT-','cnc'),
  finish:station('CNC 精加工','J','CNC-L02','L02','CNC-FIN-','cnc'),
  grind:station('平面研磨機','G','GRIND-01','GRIND','GRIND-','grind'),
  edm:station('放電加工機','E','EDM-01','EDM','EDM-','edm'),
  cmm:station('三次元量測機','M','CMM-01','CMM','CMM-','cmm'),
  robot:{group:'robot',label:'共軌搬運手臂',key:'H',prefix:'R',model:'robot'},
  straight:rail('直軌','1','LINE-'),curve:rail('90° 彎軌','2','ARC-'),
  ring:rail('區內環軌','3','LOOP-'),junction:rail('分歧轉盤','4','JCT-'),dock:rail('停靠支軌','5','SPUR-')
};
export const groupOf=row=>catalog[row.type].group;
const fixedStops=initialRails.map(placedRail).map(r=>r.stop).filter(s=>s&&s.use!=='bay');
const sameDirection=(a,b)=>a[0]*b[0]+a[1]*b[1]>.9999;
function fixedAnchor(stop){
  return stop&&fixedStops.find(s=>dist(stop.p,s.p)<.001&&sameDirection(stop.dir,s.dir));
}
function railInFactory(row){
  const rail=placedRail(row);
  if(!rail.stop)return rail;
  const anchor=fixedAnchor(rail.stop);
  if(anchor)return {...rail,stop:{...rail.stop,code:anchor.code,use:anchor.use}};
  if(rail.stop.use!=='bay')return {...rail,stop:{...rail.stop,code:row.id}};
  return rail;
}
const defaults=Object.entries(DEMO.stations).map(([id,s])=>{
  const type=Object.keys(catalog).find(k=>catalog[k].source===id)??'rough';
  return {id,type,pose:{x:s.x,z:s.z,turn:0}};
});
for(const [id,home] of Object.entries(DEMO.armStart)){
  const s=placedRail(initialRails.find(r=>r.id==='DOCK-'+home)).stop;
  defaults.push({id,type:'robot',pose:{x:s.p[0],z:s.p[1],turn:quarter(yawOf(s.dir))}});
}
defaults.push(...initialRails);
const originals=new Map(defaults.map(r=>[r.id,r]));
// 料倉與換爪站的停靠支軌是場地的一部分（P2 決定 D2）：存檔一定要有，而且在原位。其他模組都可以拿掉。
const fixedRails=initialRails.filter(r=>placedRail(r).stop?.use==='fixed').map(r=>r.id);
const clone=()=>({version:2,modules:defaults.map(r=>({...r,pose:{...r.pose}})),preferred:{wire:'WIRE-01'}});
const same=(a,b)=>a.turn===b.turn&&Math.hypot(a.x-b.x,a.z-b.z)<.0001;
const goodPose=p=>p&&Number.isFinite(p.x)&&Number.isFinite(p.z)&&Number.isInteger(p.turn)&&p.turn>=0&&p.turn<4;
const limit=(p,floor,margin=0)=>Math.abs(p[0])+margin<=floor.width/2+.0001&&Math.abs(p[1])+margin<=floor.depth/2+.0001;
const offset=type=>{const s=DEMO.stations[catalog[type].source];return [s.dock[0]-s.x,s.dock[1]-s.z];};
const origin=p=>[p.x,p.z];
const typeMemo=new WeakMap();
const carriageBounds=([x,z])=>({left:x-.73,right:x+.73,back:z-.73,front:z+.73});
function context(layout,exclude){
  if(!typeMemo.has(layout))typeMemo.set(layout,new Map());
  const cache=typeMemo.get(layout);
  if(cache.has(exclude))return cache.get(exclude);
  const rows=layout.modules.filter(r=>r.id!==exclude),rails=rows.filter(r=>groupOf(r)==='rail').map(railInFactory);
  const stops=rails.map(r=>r.stop).filter(Boolean),units=rows.filter(r=>groupOf(r)!=='rail');
  const machines=units.filter(r=>groupOf(r)==='machine').map(r=>({id:r.id,...r.pose,offset:offset(r.type)}));
  const obstacles=[...fixedEquipment,...machines.map(m=>({id:m.id,box:wireBounds(m)}))];
  const joints=new Map(),legs=[];
  for(const r of rails){
    for(const port of r.ports){
      const key=pointKey(port.p);
      if(!joints.has(key))joints.set(key,[]);
      joints.get(key).push({id:r.id,port});
    }
    for(const [a,b] of railLegs(r,true))legs.push({a,b,id:r.id,
      left:Math.min(a[0],b[0]),right:Math.max(a[0],b[0]),back:Math.min(a[1],b[1]),front:Math.max(a[1],b[1])});
  }
  const taken=new Map();
  for(const row of units){
    const s=alignedStop(row,stops);
    if(s)taken.set(s.rail,row.id);
  }
  const carriages=units.filter(r=>groupOf(r)==='robot').map(r=>({id:r.id,box:carriageBounds(origin(r.pose)),p:origin(r.pose)}));
  const ctx={rails,stops,units,machines,obstacles,legs,taken,joints,carriages};
  cache.set(exclude,ctx);return ctx;
}
export function nextModule(layout,type){
  const prefix=catalog[type].prefix;
  const used=new Set(layout.modules.map(r=>r.id));
  let n=1,id;
  do{id=prefix+(type==='robot'?String(n):String(n).padStart(2,'0'));n++;}while(used.has(id));
  return {id,type,...(catalog[type].group==='rail'?{shape:type}:{}),pose:{x:0,z:0,turn:0}};
}
function allowedStop(row,s){
  return groupOf(row)==='robot'?s.use!=='fixed':s.use==='bay';
}
function stopTarget(row,s,turn=row.pose.turn){
  if(groupOf(row)==='robot'){
    const base=quarter(yawOf(s.dir)),reverse=turn===(base+2)%4;
    return {x:s.p[0],z:s.p[1],turn:reverse?turn:base};
  }
  const t=quarter(Math.atan2(-s.dir[0],-s.dir[1])),d=rotate(offset(row.type),t);
  return {x:s.p[0]-d[0],z:s.p[1]-d[1],turn:t};
}
function alignedStop(row,stops){
  return stops.find(s=>allowedStop(row,s)&&same(row.pose,stopTarget(row,s)));
}
const outside=(pose,floor)=>!limit(origin(pose),floor);
const bad=(pose,message)=>({pose,message,kind:'invalid',valid:false});
const good=(pose,kind,message,extra={})=>({pose,kind,message,valid:true,...extra});
const opposite=(a,b)=>!a||!b||a[0]*b[0]+a[1]*b[1]<-.96;

// Stock turntables and a few original feeders have authored multi-way joints.
const authoredJoints=new Map();
for(const rail of initialRails.map(placedRail))for(const p of rail.ports){
  const key=pointKey(p.p);
  if(!authoredJoints.has(key))authoredJoints.set(key,new Set());
  authoredJoints.get(key).add(rail.id);
}
function availableJoint(row,ctx,p){
  const key=pointKey(p),others=ctx.joints.get(key)??[];
  return others.length<2||authoredJoints.get(key)?.has(row.id)&&others.every(o=>authoredJoints.get(key).has(o.id));
}
function railTargets(row,ctx,turn,near){
  const choices=[],seen=new Set(),shape=railShapes[row.shape];
  for(const r of ctx.rails)for(const dest of r.ports)for(const src of shape.ports){
    const dir=src.dir&&rotate(src.dir,turn);
    if(!opposite(dir,dest.dir)||!availableJoint(row,ctx,dest.p))continue;
    const delta=rotate(src.p,turn),x=dest.p[0]-delta[0],z=dest.p[1]-delta[1];
    if(near&&Math.hypot(x-near.x,z-near.z)>1.05)continue;
    const tag=pointKey([x,z]);if(seen.has(tag))continue;seen.add(tag);
    choices.push({id:r.id,label:r.id,pose:{x,z,turn},joint:dest.p});
  }
  if(shape.stop){
    const dir=rotate(shape.stop.dir,turn),delta=rotate(shape.stop.p,turn),occupied=new Set(ctx.taken.values());
    const addSeat=(id,p)=>{
      const pose={x:p[0]-delta[0],z:p[1]-delta[1],turn},tag=pointKey(origin(pose));
      if(seen.has(tag)||near&&dist(origin(near),origin(pose))>1.05)return;
      choices.push({id,label:id+' 停靠面',pose,joint:p});seen.add(tag);
    };
    for(const unit of ctx.units){
      if(occupied.has(unit.id)||!allowedStop(unit,shape.stop))continue;
      const p=groupOf(unit)==='robot'?origin(unit.pose):at(unit.pose,offset(unit.type));
      if(same(unit.pose,stopTarget(unit,{p,dir})))addSeat(unit.id,p);
    }
    for(const seat of fixedStops){
      if(sameDirection(dir,seat.dir)&&!ctx.stops.some(s=>s.code===seat.code))addSeat(seat.code,seat.p);
    }
  }
  return choices;
}
// A common end is a joint. Overlaid or intersecting centre lines have no physical turnout.
function collidingRails(a,b,c,d,clearance){
  const cross=(x,z,u,v)=>x*v-z*u;
  const dx=b[0]-a[0],dz=b[1]-a[1],ux=d[0]-c[0],uz=d[1]-c[1],x=c[0]-a[0],z=c[1]-a[1];
  const det=cross(dx,dz,ux,uz);
  const n=dx*dx+dz*dz;if(!n)return false;
  if(Math.abs(det)<1e-7){
    if(Math.abs(cross(x,z,dx,dz))>clearance*Math.sqrt(n))return false;
    const t=(x*dx+z*dz)/n,u=t+(ux*dx+uz*dz)/n;
    return (Math.min(1,Math.max(t,u))-Math.max(0,Math.min(t,u)))*Math.sqrt(n)>.04;
  }
  const t=cross(x,z,ux,uz)/det,u=cross(x,z,dx,dz)/det;
  if(t<-.0001||t>1.0001||u<-.0001||u>1.0001)return false;
  return t>.0001&&t<.9999||u>.0001&&u<.9999;
}
function checkRail(row,pose,ctx,floor){
  const rail=placedRail({...row,pose}),legs=railLegs(rail,true);
  const anchor=fixedAnchor(rail.stop);
  const fixed=ctx.obstacles.filter(o=>o.id!==anchor?.code);
  const joints=new Set();
  for(const port of rail.ports){
    const key=pointKey(port.p),others=ctx.joints.get(key);
    if(!others)continue;
    if(!availableJoint(row,ctx,port.p))return '軌道接面已占用';
    if(others.some(o=>!opposite(port.dir,o.port.dir)))return '軌端朝向不合，請旋轉模組';
    joints.add(key);
  }
  for(const [a,b] of legs){
    if(!limit(a,floor,.45)||!limit(b,floor,.45))return '軌道超出地板範圍';
    for(const o of fixed)if(railCrosses(o.box,a,b))return '軌道與 '+o.id+' 重疊';
    for(const arm of ctx.carriages){
      if(rail.stop&&dist(arm.p,rail.stop.p)<.001)continue;
      if(railCrosses(arm.box,a,b))return '軌道占用 '+arm.id+' 的停靠空間';
    }
    const left=Math.min(a[0],b[0])-.64,right=Math.max(a[0],b[0])+.64;
    const back=Math.min(a[1],b[1])-.64,front=Math.max(a[1],b[1])+.64;
    for(const l of ctx.legs){
      if(l.right<left||l.left>right||l.front<back||l.back>front)continue;
      const shared=[a,b].find(p=>dist(p,l.a)<.00001||dist(p,l.b)<.00001);
      if(shared&&!joints.has(pointKey(shared)))return '請將軌端接到 '+l.id+' 的開放接面';
      if(collidingRails(a,b,l.a,l.b,.64))return '軌道與 '+l.id+' 交叉或重疊';
    }
  }
  return '';
}
function inspectRail(row,point,ctx,floor){
  const targets=railTargets(row,ctx,point.turn,point).sort((a,b)=>dist(origin(a.pose),origin(point))-dist(origin(b.pose),origin(point)));
  if(targets.length){
    for(const target of targets){
      const error=checkRail(row,target.pose,ctx,floor);
      if(!error)return good(target.pose,'joint','軌端已對齊 '+target.id,{rail:target.id,joint:target.joint});
    }
  }
  const error=checkRail(row,point,ctx,floor);
  if(error)return bad(point,error);
  const placed=placedRail({...row,pose:point});
  for(const r of ctx.rails)for(const a of placed.ports)for(const b of r.ports){
    if(dist(a.p,b.p)<.20&&!opposite(a.dir,b.dir))return bad(point,'軌端朝向不合，請旋轉模組');
  }
  return good(point,'free','獨立軌段，接入路網後可通行');
}

// floor：草稿的場地邊界（plan-state 的 resources.floor）。新放的模組要在場地內；場地縮小後已在場外的模組由 resourceIssues 回報。
export function inspectModule(layout,row,point,floor=factoryFloor){
  if(!goodPose(point)||outside(point,floor))return bad(point,'位置或朝向超出廠區範圍');
  const ctx=context(layout,row.id),group=groupOf(row);
  // Installed paths may have a designed turnout inside a curved feeder.
  if(group==='rail')return inspectRail(row,point,ctx,floor);
  const targets=ctx.stops.filter(s=>allowedStop(row,s)).map(s=>({s,pose:stopTarget(row,s,point.turn)}));
  targets.sort((a,b)=>dist(origin(a.pose),origin(point))-dist(origin(b.pose),origin(point)));
  const target=targets[0],atStop=target&&dist(origin(point),origin(target.pose))<=1.45;
  if(atStop){
    const {s,pose}=target,other=ctx.taken.get(s.rail);
    if(other)return bad(pose,'停靠位 '+s.code+' 已由 '+other+' 使用');
    if(point.turn!==pose.turn)return bad(point,'停靠位 '+s.code+' 需要 '+pose.turn*90+'°，請調整朝向');
    if(group==='robot'){
      const body=carriageBounds(s.p);
      const hit=[...ctx.obstacles,...ctx.carriages].find(o=>o.id!==s.code&&overlaps(body,o.box));
      if(hit)return bad(pose,'滑座與 '+hit.id+' 重疊');
      return good(pose,'dock','滑座已對齊停靠位 '+s.code,{socket:s});
    }
  }else if(group==='robot')return bad(point,'請將滑座對準空閒停靠位');
  const side=atStop?null:nearestSide(point,ctx.machines,.65);
  const pose=atStop?target.pose:{x:side?.x??point.x,z:side?.z??point.z,turn:point.turn};
  const box=wireBounds(pose),lane=loadingLane({...pose,offset:offset(row.type)});
  if(!limit([box.left,box.back],floor)||!limit([box.right,box.front],floor))return bad(pose,'機台超出地板範圍');
  const hit=[...ctx.obstacles,...ctx.carriages].find(o=>overlaps(box,o.box)||overlaps(lane,o.box));
  if(hit)return bad(pose,'機台或進料面與 '+hit.id+' 重疊');
  const door=ctx.machines.find(m=>overlaps(box,loadingLane(m)));
  if(door)return bad(pose,'占用 '+door.id+' 的上下料空間');
  if(ctx.legs.some(l=>railCrosses(box,l.a,l.b)))return bad(pose,'機台占用軌道或滑座通道');
  if(atStop)return good(pose,'dock','已對齊停靠位 '+target.s.code+' 的進料接面',{socket:target.s});
  if(side)return good(pose,'side','已對齊 '+side.contact.instance+' 的底座側面，尚未接軌',{contact:side.contact});
  return good(pose,'free','空地可部署，接上停靠位後可執行工單');
}

export function placementTargets(layout,row,turn,floor=factoryFloor){
  const ctx=context(layout,row.id);
  if(groupOf(row)!=='rail'){
    const choices=ctx.stops.filter(s=>allowedStop(row,s)).map(s=>({id:s.code,label:s.code,pose:stopTarget(row,s,turn),occupied:ctx.taken.get(s.rail)}));
    const fav=row.type==='wire'?['A','B']:row.type==='robot'?['I1','I2']:[catalog[row.type].source];
    const rank=id=>fav.includes(id)?fav.indexOf(id):-1;
    return choices.sort((a,b)=>(rank(a.id)<0?100:rank(a.id))-(rank(b.id)<0?100:rank(b.id))||Number(!!a.occupied)-Number(!!b.occupied));
  }
  const choices=[];
  for(const t of railTargets(row,ctx,turn)){
    if(!checkRail(row,t.pose,ctx,floor))choices.push({...t,id:String(choices.length),label:t.label+' · '+t.pose.x.toFixed(1)+', '+t.pose.z.toFixed(1)});
  }
  return choices;
}
export function commitModule(layout,row,point,floor=factoryFloor){
  const placement=inspectModule(layout,row,point,floor);
  if(!placement.valid)throw new Error(placement.message);
  const next={...row,pose:{...placement.pose}};
  const exists=layout.modules.some(r=>r.id===row.id);
  return {version:2,modules:exists?layout.modules.map(r=>r.id===row.id?next:r):[...layout.modules,next],
    preferred:groupOf(row)==='machine'&&placement.socket?{...layout.preferred,[row.type]:row.id}:layout.preferred};
}
// 存檔裡的一份布局：格式不符就丟例外。草稿與正式布局（plan-state.js）都經過這裡。
export function parseFactoryLayout(data){
  const seen=new Set();
  if(data?.version!==2||!Array.isArray(data.modules))throw Error();
  const modules=data.modules.map(r=>{
    if(!Object.hasOwn(catalog,r.type)||typeof r.id!=='string'||!/^[A-Z0-9-]+$/.test(r.id)||seen.has(r.id)||!goodPose(r.pose))throw Error();
    const original=originals.get(r.id),spec=catalog[r.type];
    if(original?original.type!==r.type:!r.id.startsWith(spec.prefix)||!/^\d+$/.test(r.id.slice(spec.prefix.length)))throw Error();
    const row={id:r.id,type:r.type,pose:{x:r.pose.x,z:r.pose.z,turn:r.pose.turn}};
    if(spec.group==='rail'){
      if(!Object.hasOwn(railShapes,r.shape)||railShapes[r.shape].type!==r.type||r.shape!==(original?.shape??r.type))throw Error();
      row.shape=r.shape;
    }
    seen.add(r.id);return row;
  });
  if(fixedRails.some(id=>!modules.some(r=>r.id===id&&same(r.pose,originals.get(id).pose))))throw Error();
  const preferred=Object.fromEntries(Object.entries(data.preferred??{}).filter(([type,id])=>modules.some(r=>r.type===type&&r.id===id)));
  return {version:2,modules,preferred};
}
// 場地與庫存（P2-2）。庫存算可搬動的模組；料倉與換爪站的停靠支軌是場地的一部分（D2），不占庫存。
// type Resources = { floor:{width,depth}, stock:Record<type,number>, prices:Record<type,number> }
export const floorRange={min:20,max:150};
const stocked=row=>!fixedRails.includes(row.id);
export function placedCounts(layout){
  const counts=Object.fromEntries(Object.keys(catalog).map(type=>[type,0]));
  for(const r of layout.modules)if(stocked(r))counts[r.type]++;
  return counts;
}
// 預設：出廠場地，庫存等於出廠場景的數量
export const defaultResources=()=>({floor:{...factoryFloor},stock:placedCounts(clone()),prices:{...demoPrices}});
export function parseResources(data){
  const {floor,stock,prices}=data??{},types=Object.keys(catalog);
  const size=n=>Number.isFinite(n)&&n>=floorRange.min&&n<=floorRange.max;
  if(!size(floor?.width)||!size(floor?.depth))throw Error();
  if(!types.every(t=>Number.isInteger(stock?.[t])&&stock[t]>=0&&Number.isFinite(prices?.[t])&&prices[t]>=0))throw Error();
  return {floor:{width:floor.width,depth:floor.depth},
    stock:Object.fromEntries(types.map(t=>[t,stock[t]])),prices:Object.fromEntries(types.map(t=>[t,prices[t]]))};
}
const unitOf={machine:'台',robot:'支',rail:'段'};
export const unitLabel=type=>unitOf[catalog[type].group];
function insideFloor(row,floor){
  const group=groupOf(row);
  if(group==='rail')return railLegs(placedRail(row),true).every(([a,b])=>limit(a,floor,.45)&&limit(b,floor,.45));
  if(group==='robot')return limit(origin(row.pose),floor);
  const box=wireBounds(row.pose);
  return limit([box.left,box.back],floor)&&limit([box.right,box.front],floor);
}
// 超量與出界：擋套用，不擋草稿編輯（使用者可能先縮場地再搬設備）
export function resourceIssues(layout,{floor,stock}){
  const issues=[];
  for(const [type,n] of Object.entries(placedCounts(layout))){
    if(n>stock[type])issues.push(`${catalog[type].label} 配置 ${n} ${unitLabel(type)}，庫存 ${stock[type]} ${unitLabel(type)}`);
  }
  const out=layout.modules.filter(r=>!insideFloor(r,floor)).map(r=>r.id);
  if(out.length)issues.push(out.slice(0,4).join('、')+(out.length>4?` 等 ${out.length} 個模組`:' ')+'超出場地邊界');
  return issues;
}
export function restoreFactoryLayout(raw,oldWire){
  const initial=clone();
  if(raw)try{return parseFactoryLayout(JSON.parse(raw));}
  catch{console.warn('布局存檔格式不符，改用預設布局');}
  const wire=restoreWireLayout(oldWire);
  initial.modules=initial.modules.filter(r=>r.type!=='wire');
  for(const r of wire.instances)initial.modules.push({id:r.id,type:'wire',pose:{...r.pose}});
  initial.preferred.wire=wire.activeId;
  return initial;
}

// order 決定要檢查與模擬哪些工序；場上用不到的機台不算問題。
export function factoryConfig(layout,order=ORDERS['SO-001']){
  const recipe=order.recipe;
  const ctx=context(layout,null),net=buildRailNetwork(ctx.rails);
  const stations={},armStart={},armPlacements={},armToolDock={},railLocations={},service={...DEMO.service};
  const issues=[],occupied=new Set();
  const fixedPort=(id,p)=>ctx.stops.find(s=>s.code===id&&dist(s.p,p)<.001);
  for(const [id,s] of Object.entries(DEMO.stores)){
    if(fixedPort(id,s.dock))railLocations[id]=s.dock;
  }
  for(const [id,s] of Object.entries(DEMO.service)){
    if(fixedPort(id,[s.x,s.z]))railLocations[id]=[s.x,s.z];
  }
  const raw=DEMO.stores.RAW.dock,forward=net.reachable(raw),back=net.reachable(raw,true);
  const reachable=p=>p&&forward.has(pointKey(p))&&back.has(pointKey(p));
  for(const id of Object.keys(DEMO.stores))if(!reachable(railLocations[id]))issues.push(id+' 料倉未接軌');
  const available={};
  for(const r of ctx.units){
    const spec=catalog[r.type],pose=r.pose,s=alignedStop(r,ctx.stops);
    const attached=s&&!occupied.has(s.rail);
    if(attached)occupied.add(s.rail);
    const online=attached&&reachable(s.p);
    if(spec.group==='machine'){
      const base=DEMO.stations[r.id]??DEMO.stations[spec.source],dock=attached?s.p:at(pose,offset(r.type));
      stations[r.id]={...base,x:pose.x,z:pose.z,yaw:pose.turn*Math.PI/2,dock,socket:online?s.code:null};
      if(online){(available[r.type]??=[]).push(r.id);railLocations[r.id]=s.p;}
    }else{
      const preferred=Number(r.id.slice(1))%2?'T1':'T2';
      const t=[preferred,preferred==='T1'?'T2':'T1'].find(id=>reachable(railLocations[id]));
      const yaw=attached?yawOf(s.dir)+(quarter(yawOf(s.dir))===pose.turn?0:Math.PI):pose.turn*Math.PI/2;
      armPlacements[r.id]={position:origin(pose),yaw,socket:attached?s.code:null};
      if(online&&t){
        const home=['I1','I2'].includes(s.code)&&railLocations[s.code]?s.code:'HOME-'+r.id;
        if(!service[home])service[home]={zone:'SERVICE',x:pose.x,z:pose.z};
        armStart[r.id]=home;armToolDock[r.id]=t;railLocations[home]=s.p;
      }
    }
  }
  if(!Object.keys(armStart).length)issues.push('搬運手臂缺少連通的停靠位或換爪站');
  const route=recipe.route.map(step=>{
    const type=Object.keys(catalog).find(k=>catalog[k].stage===step.id);
    const ids=[...(available[type]??[])],pref=layout.preferred[type];
    if(ids.includes(pref)){ids.splice(ids.indexOf(pref),1);ids.unshift(pref);}
    if(!ids.length)issues.push(step.title+'：沒有接軌的'+catalog[type].label);
    return {...step,machines:type==='wire'?ids.slice(0,1):ids};
  });
  const activeId=route.find(s=>s.id==='WIRE')?.machines[0]??null;
  // Keep the validated original timetable for the shipped cell and saved A/B wire layouts.
  const originalEquipment=layout.modules.every(r=>r.type==='wire'||originals.has(r.id)&&same(r.pose,originals.get(r.id).pose));
  const originalWireDocks=ctx.units.filter(r=>r.type==='wire').every(r=>[null,'A','B'].includes(stations[r.id].socket));
  const originalStages=recipe.id===DEMO.recipe.id&&route.every((s,i)=>s.id==='WIRE'||s.machines.join()===DEMO.recipe.route[i].machines.join());
  const legacy=!issues.length&&originalEquipment&&originalWireDocks&&originalStages;
  return {...DEMO,order,stations,recipe:{...recipe,quantity:order.quantity,route},service,armStart,armPlacements,armToolDock,
    ...(!legacy&&{railNetwork:net,railLocations}),layoutRails:ctx.rails,activeWire:activeId,layoutIssues:issues};
}

// Hermes 的 get_layout 讀這份（P1-5）：每個模組的穩定 ID、機型、位置與連接，空停靠位，布局問題。
// 只讀不寫。位置四捨五入到公分，朝向用度數。
const cm=n=>Math.round(n*100)/100;
export function layoutSnapshot(layout){
  const ctx=context(layout,null),links=new Map();
  for(const sharing of ctx.joints.values())for(const a of sharing)for(const b of sharing){
    if(a.id!==b.id)(links.get(a.id)??links.set(a.id,new Set()).get(a.id)).add(b.id);
  }
  const modules=layout.modules.map(r=>{
    const spec=catalog[r.type],row={id:r.id,type:r.type,label:spec.label,group:spec.group,x:cm(r.pose.x),z:cm(r.pose.z),turn:r.pose.turn*90};
    if(spec.group==='rail')return {...row,links:[...(links.get(r.id)??[])].sort()};
    return {...row,dock:alignedStop(r,ctx.stops)?.code??null};
  });
  const emptyDocks=ctx.stops.filter(s=>s.use!=='fixed'&&!ctx.taken.has(s.rail))
    .map(s=>({code:s.code,x:cm(s.p[0]),z:cm(s.p[1]),accepts:s.use==='bay'?['machine','robot']:['robot']}));
  return {modules,emptyDocks,issues:factoryConfig(layout).layoutIssues};
}
