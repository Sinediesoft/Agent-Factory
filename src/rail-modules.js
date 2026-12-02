// Local X/Z paths are the source for rendering, endpoint snapping and transport.
import {DEMO} from './config.js';
import {makeTrackLayout, wireSockets} from './track-layout.js';

const track=makeTrackLayout(DEMO);
export const railGauge=track.gaugeM;
export const railHeight=track.railHeightM;
export const railShapes={};
export const initialRails=[];
export const pointKey=p=>p.map(n=>Math.round(n*100000)).join(',');
export const dist=(a,b)=>Math.hypot(a[0]-b[0],a[1]-b[1]);
export function rotate([x,z],turn) {
  return [[x,z],[z,-x],[-x,-z],[-z,x]][turn];
}
export function at(pose,point) {
  const [x,z]=rotate(point,pose.turn);
  return [x+pose.x,z+pose.z];
}
export const yawOf=([x,z])=>-Math.atan2(z,x);
export const quarter=yaw=>((Math.round(yaw/(Math.PI/2))%4)+4)%4;
const unit=([x,z])=>{const l=Math.hypot(x,z);return [x/l,z/l];};
const minus=(a,b)=>[a[0]-b[0],a[1]-b[1]];
const shapeByRow=new WeakMap();

function define(id,type,origin,paths,{ports,stop,rotor,oneWay,installed=true}={}) {
  const local=p=>minus(p,origin);
  const ends=ports??paths.flatMap(p=>[
    {p:p[0],dir:unit(minus(p[0],p[1]))},
    {p:p.at(-1),dir:unit(minus(p.at(-1),p.at(-2)))}
  ]);
  railShapes[id]={type,paths:paths.map(path=>path.map(local)),ports:ends.map(port=>({...port,p:local(port.p)})),
    stop:stop&&{...stop,p:local(stop.p),end:local(stop.end)},rotor:rotor&&local(rotor),oneWay:Boolean(oneWay)};
  if(installed)initialRails.push({id,type,shape:id,pose:{x:origin[0],z:origin[1],turn:0}});
}
const tip=(a,b)=>({p:a,dir:unit(minus(a,b))});
const dockEnds=[];
for(const [i,zone] of DEMO.branchOrder.entries()){
  const p=track.main.path.slice(i,i+2);
  define('MAIN-'+zone,'straight',p[0],[p],{oneWay:true,ports:p.map(p=>({p}))});
}
for(const b of track.branches){
  const pts=new Map(b.paths.flatMap(path=>[path[0],path.at(-1)]).map(p=>[pointKey(p),{p}]));
  define('JCT-'+b.id,'junction',b.paths[0][0],b.paths,{ports:[...pts.values()],rotor:b.paths[0][0]});
  dockEnds.push(...b.paths.map(p=>p.at(-1)));
}
const wireB=wireSockets()[1];
const docks=[...track.docks,{id:'WIRE-B',path:[wireB.entry,wireB.dock],railEnd:wireB.railEnd}];
for(const dock of docks){
  const path=dock.path.slice(dock.railStartIndex??0);
  const end=path.at(-1),prev=path.at(-2);
  const dir=unit(minus(end,prev));
  const use=DEMO.stores[dock.id]||dock.id[0]==='T'?'fixed':/^I[12]$/.test(dock.id)?'park':'bay';
  const code=dock.id==='WIRE-01'?'A':dock.id==='WIRE-B'?'B':dock.id;
  const ports=[{p:path[0]}];
  // Successive CNC feeders join at the tangent of the preceding bend.
  if(path.length>3)ports.push({p:path[1]});
  define('DOCK-'+dock.id,'dock',path[0],[path],{ports,stop:{p:end,end:dock.railEnd,dir,use,code}});
  dockEnds.push(path[0]);
}
for(const ring of track.rings){
  const [cx,cz]=ring.center,r=ring.radiusM;
  const ports=[...dockEnds.filter(p=>Math.abs(dist(p,ring.center)-r)<1e-6),
    [cx+r,cz],[cx-r,cz],[cx,cz+r],[cx,cz-r]];
  const distinct=new Map([...ring.path.slice(0,-1),...ports].map(p=>[pointKey(p),p]));
  const ordered=[...distinct.values()].sort((a,b)=>Math.atan2(a[1]-cz,a[0]-cx)-Math.atan2(b[1]-cz,b[0]-cx));
  const sockets=new Map(ports.map(p=>[pointKey(p),{p}]));
  define('RING-'+ring.id,'ring',ring.center,[[...ordered,ordered[0]]],{ports:[...sockets.values()]});
}
const origin=[0,0];
define('straight','straight',origin,[[origin,[0,-4]]],{installed:false});
const arc=Array.from({length:17},(_,i)=>{const a=i*Math.PI/32;return [2-2*Math.cos(a),-2*Math.sin(a)];});
define('curve','curve',origin,[arc],{installed:false,ports:[{p:arc[0],dir:[0,1]},{p:arc.at(-1),dir:[1,0]}]});
const ring=Array.from({length:49},(_,i)=>[2*Math.cos(i*Math.PI/24),2*Math.sin(i*Math.PI/24)]);
define('ring','ring',origin,[ring],{installed:false,ports:[0,12,24,36].map(i=>({p:ring[i]}))});
const forks=[[0,3],[0,-3],[3,0]];
define('junction','junction',origin,forks.map(p=>[origin,p]),{installed:false,ports:forks.map(p=>tip(p,origin)),rotor:origin});
define('dock','dock',origin,[[origin,[0,-4]]],{installed:false,ports:[{p:origin,dir:[0,1]}],
  stop:{p:[0,-4],end:[0,-4.82],dir:[0,-1],use:'bay'}});

export function placedRail(row) {
  if(shapeByRow.has(row))return shapeByRow.get(row);
  const shape=railShapes[row.shape],point=p=>at(row.pose,p);
  const stop=shape.stop&&{...shape.stop,p:point(shape.stop.p),end:point(shape.stop.end),dir:rotate(shape.stop.dir,row.pose.turn),
    code:row.id===row.shape?shape.stop.code:row.id,rail:row.id};
  const placed={id:row.id,type:row.type,paths:shape.paths.map(p=>p.map(point)),
    ports:shape.ports.map(port=>({p:point(port.p),dir:port.dir&&rotate(port.dir,row.pose.turn)})),stop,
    rotor:shape.rotor&&point(shape.rotor),oneWay:shape.oneWay};
  shapeByRow.set(row,placed);return placed;
}
export function railLegs(rail,physical=false){
  const legs=rail.paths.flatMap(path=>path.slice(1).map((p,i)=>[path[i],p]));
  if(physical&&rail.stop)legs.push([rail.stop.p,rail.stop.end]);
  return legs;
}
