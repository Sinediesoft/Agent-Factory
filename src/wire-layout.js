import { DEMO, factoryFloor } from './config.js';
import { stationPoint } from './cnc-front-transfer.js';
import { makeTrackLayout, wireDockOffset, wireSockets } from './track-layout.js';

export const wireId = 'WIRE-01';
export const wireLayoutKey = 'agentFactory.wire-layout.v1';
export const sockets = wireSockets();
export const moduleBase = {width:4.10, depth:4.00};
const sideSnapDistance = .65, dockSnapDistance = 1.45;
const original = DEMO.stations[wireId];
const neighbors = Object.entries(DEMO.stations).filter(([id]) => id !== wireId)
  .map(([id,station]) => ({id, ...station, turn:0}));

export function dockPlacement(socket) {
  const [dx,dz] = stationPoint({x:0,z:0,yaw:socket.turn*Math.PI/2}, ...wireDockOffset);
  return {x:socket.dock[0]-dx,z:socket.dock[1]-dz,turn:socket.turn};
}

function frame(pose) {
  return {x:pose.x, z:pose.z, yaw:pose.turn*Math.PI/2};
}

export function wireBounds({x,z,turn=0}) {
  const {width,depth} = moduleBase;
  const [w,d] = turn%2 ? [depth,width] : [width,depth];
  return {left:x-w/2,right:x+w/2,back:z-d/2,front:z+d/2};
}

export function overlaps(a,b) {
  const eps = .001; // Surface contact is legal.
  return a.left < b.right-eps && a.right > b.left+eps && a.back < b.front-eps && a.front > b.back+eps;
}

export const fixedEquipment = [
  ...Object.entries(DEMO.stores).map(([id,m]) => ({id,box:wireBounds(m)})),
  ...Object.entries(DEMO.service).map(([id,m]) => ({id,box:{left:m.x-1.25,right:m.x+1.25,back:m.z-1.25,front:m.z+1.25}})),
];

export function loadingLane(pose) {
  const station = frame(pose);
  const dock = pose.dock ?? stationPoint(station,...(pose.offset??wireDockOffset));
  const dx = dock[0]-pose.x, dz = dock[1]-pose.z;
  const side = dx*Math.cos(station.yaw) - dz*Math.sin(station.yaw);
  const front = dx*Math.sin(station.yaw) + dz*Math.cos(station.yaw);
  const a = stationPoint(station,side-1.05,moduleBase.depth/2);
  const b = stationPoint(station,side+1.05,front+.85);
  return {left:Math.min(a[0],b[0]),right:Math.max(a[0],b[0]),back:Math.min(a[1],b[1]),front:Math.max(a[1],b[1])};
}

const tracks = makeTrackLayout();
const railPaths = [tracks.main.path, ...tracks.rings.map(r=>r.path), ...tracks.branches.flatMap(b=>b.paths),
  ...tracks.docks.map(d=>d.railEnd?[...d.path,d.railEnd]:d.path), [sockets[1].entry,sockets[1].railEnd]];

// Clip the rail centerline against the footprint expanded by the carriage half-width.
export function railCrosses(box,a,b) {
  let from = 0, to = 1;
  for (const [axis,low,high] of [[0,box.left-.67,box.right+.67],[1,box.back-.67,box.front+.67]]) {
    const delta = b[axis]-a[axis];
    if (Math.abs(delta)<1e-9) {
      if (a[axis]<low || a[axis]>high) return false;
    } else {
      const u=(low-a[axis])/delta, v=(high-a[axis])/delta;
      from=Math.max(from,Math.min(u,v)); to=Math.min(to,Math.max(u,v));
      if (from>to) return false;
    }
  }
  return true;
}

export function nearestSide(point,machines,tolerance) {
  let best = null;
  for (const machine of machines) {
    if (point.turn%2 !== machine.turn%2) continue;
    for (const sign of [-1,1]) {
      const [x,z] = stationPoint(frame(machine),sign*moduleBase.width,0);
      const distance = Math.hypot(x-point.x,z-point.z);
      if (distance>tolerance || best && distance>=best.distance) continue;
      const ourSign = point.turn===machine.turn ? -sign : sign;
      best={x,z,distance,contact:{instance:machine.id,face:ourSign>0?'right':'left',otherFace:sign>0?'right':'left'}};
    }
  }
  return best;
}

export function inspectWirePlacement(point,others=[],snap=true) {
  const {x,z,turn} = point;
  const invalid = (message,pose=point) => ({valid:false,kind:'invalid',message,pose});
  if (!Number.isFinite(x)||!Number.isFinite(z)||!Number.isInteger(turn)||turn<0||turn>3)
    return invalid('請選擇有效的位置與朝向');
  const socket = sockets.find(s=>{
    const target=dockPlacement(s);
    return Math.hypot(x-target.x,z-target.z)<=(snap?dockSnapDistance:.001);
  });
  if (socket) {
    const occupied=others.find(item=>item.socket===socket.id);
    if (occupied) return invalid('停靠位 '+socket.id+' 已由 '+occupied.id+' 使用');
    if (socket.turn!==turn) return invalid('停靠位 '+socket.id+' 需要 '+socket.turn*90+'°，請調整進料方向');
  }
  const machines=[...neighbors, ...others.map(item=>({id:item.id,...item.pose}))];
  const side = socket ? null : nearestSide(point,machines,snap?sideSnapDistance:.001);
  const pose = socket ? dockPlacement(socket) : {x:side?.x??x,z:side?.z??z,turn};
  const box = wireBounds(pose);
  if (box.left < -factoryFloor.width/2 || box.right > factoryFloor.width/2 ||
      box.back < -factoryFloor.depth/2 || box.front > factoryFloor.depth/2)
    return invalid('機台超出地板範圍',pose);
  const obstacles=[...fixedEquipment,...machines.map(m=>({id:m.id,box:wireBounds(m)}))];
  const obstacle=obstacles.find(item=>overlaps(box,item.box));
  if (obstacle) return invalid('機身與 '+obstacle.id+' 重疊',pose);
  const lane=machines.find(m=>overlaps(box,loadingLane(m)));
  if (lane) return invalid('占用 '+lane.id+' 的上下料空間',pose);
  const doorLane=loadingLane(pose);
  const blockedDoor=obstacles.find(item=>overlaps(doorLane,item.box));
  if (blockedDoor) return invalid('進料面受 '+blockedDoor.id+' 阻擋',pose);
  if (railPaths.some(path=>path.some((b,i)=>i>0&&railCrosses(box,path[i-1],b))))
    return invalid('機台占用軌道或滑座通道',pose);
  if (socket) return {valid:true,kind:'dock',socket:socket.id,pose,message:'已對齊停靠位 '+socket.id+' 的進料接面'};
  if (side) return {valid:true,kind:'side',socket:null,contact:side.contact,pose,message:'已對齊 '+side.contact.instance+' 的底座側面，尚未接軌'};
  return {valid:true,kind:'free',socket:null,pose,message:'空地可部署，接上停靠位後可執行模擬'};
}

function assembleLayout(rows,preferred) {
  if (!rows.some(row=>row.id===wireId) || new Set(rows.map(row=>row.id)).size!==rows.length)
    throw new Error('線割機實例編號不完整');
  const instances=rows.map(row=>{
    if (!/^WIRE-[0-9]{2,}$/.test(row.id) || row.model!=='wire' || !row.pose) throw new Error('線割機資料無效');
    const others=rows.filter(other=>other!==row);
    const result=inspectWirePlacement(row.pose,others,false);
    if (!result.valid) throw new Error(result.message);
    return {id:row.id,model:'wire',pose:result.pose,socket:result.socket,contact:result.contact??null};
  });
  const connected=instances.filter(row=>row.socket);
  const activeId=connected.find(row=>row.id===preferred)?.id ?? connected[0]?.id ?? null;
  return {version:1,activeId,instances};
}

export function nextWireId(layout) {
  const n=Math.max(...layout.instances.map(row=>Number(row.id.slice(5))))+1;
  return 'WIRE-'+String(n).padStart(2,'0');
}

export function placeWireInstance(layout,id,point) {
  const others=layout.instances.filter(row=>row.id!==id);
  const result=inspectWirePlacement(point,others);
  if (!result.valid) throw new Error(result.message);
  const instance={id,model:'wire',pose:result.pose,socket:result.socket};
  const rows=layout.instances.some(row=>row.id===id) ? layout.instances.map(row=>row.id===id?instance:row) : [...others,instance];
  return assembleLayout(rows,result.socket?id:layout.activeId);
}

export function restoreWireLayout(raw) {
  if (raw) {
    try {
      const data=JSON.parse(raw);
      if (data?.version===1 && Array.isArray(data.instances)) {
        // Resolve saved links from geometry. Every module and occupied socket is revalidated.
        return assembleLayout(data.instances.map(row=>({...row,socket:null})),data.activeId);
      }
      if (data?.version===1 && data.pose)
        return assembleLayout([{id:wireId,model:'wire',pose:data.pose}],wireId);
    } catch { /* A malformed layout falls back to the known, runnable factory. */ }
  }
  return assembleLayout([{id:wireId,model:'wire',pose:dockPlacement(sockets[0])}],wireId);
}

export function configForWire(layout) {
  const stations={...DEMO.stations};
  for (const {id,pose,socket} of layout.instances) {
    const station={...original,...frame(pose),socket};
    station.dock=socket ? [...sockets.find(s=>s.id===socket).dock] : stationPoint(station,...wireDockOffset);
    stations[id]=station;
  }
  const route=DEMO.recipe.route.map(step=>step.id==='WIRE'?{...step,machines:layout.activeId?[layout.activeId]:[]}:step);
  return {...DEMO,stations,recipe:{...DEMO.recipe,route}};
}
