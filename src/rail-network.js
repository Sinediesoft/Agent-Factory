import {secondsToTicks} from './config.js';
import {dist, pointKey, yawOf} from './rail-modules.js';

export function buildRailNetwork(rails) {
  const nodes=new Map(), rotors=new Map(), routes=new Map();
  const node=p=>{
    const key=pointKey(p);
    if(!nodes.has(key))nodes.set(key,{key,p,edges:[],owners:new Set()});
    return nodes.get(key);
  };
  for(const rail of rails) {
    if(rail.rotor)rotors.set(pointKey(rail.rotor),rail.id);
    for(const path of rail.paths)for(let i=1;i<path.length;i++){
      const a=node(path[i-1]),b=node(path[i]);
      if(a===b)continue;
      const length=dist(a.p,b.p);
      a.owners.add(rail.id);b.owners.add(rail.id);
      a.edges.push({to:b,rail:rail.id,length});
      if(!rail.oneWay)b.edges.push({to:a,rail:rail.id,length});
    }
  }
  function reachable(point,reverse=false){
    const first=nodes.get(pointKey(point)),seen=new Set();
    if(!first)return seen;
    const incoming=new Map();
    if(reverse)for(const n of nodes.values())for(const e of n.edges){
      if(!incoming.has(e.to))incoming.set(e.to,[]);
      incoming.get(e.to).push(n);
    }
    const queue=[first];seen.add(first.key);
    for(let i=0;i<queue.length;i++){
      const next=reverse?incoming.get(queue[i])??[]:queue[i].edges.map(e=>e.to);
      for(const n of next)if(!seen.has(n.key)){queue.push(n);seen.add(n.key);}
    }
    return seen;
  }
  function pathBetween(from,to){
    const start=nodes.get(pointKey(from)),end=nodes.get(pointKey(to));
    if(!start||!end)throw new Error('停靠位尚未接上軌道');
    const key=start.key+'>'+end.key;
    if(routes.has(key))return routes.get(key);
    const distance=new Map([[start,0]]),parent=new Map(),queue=new Set([start]);
    while(queue.size){
      let best;
      for(const n of queue)if(!best||distance.get(n)<distance.get(best))best=n;
      if(best===end)break;
      queue.delete(best);
      for(const edge of best.edges){
        const d=distance.get(best)+edge.length;
        if(d>=(distance.get(edge.to)??Infinity))continue;
        distance.set(edge.to,d);parent.set(edge.to,{prev:best,rail:edge.rail});queue.add(edge.to);
      }
    }
    if(!distance.has(end))throw new Error('兩個停靠位之間的軌道中斷');
    const path=[];
    for(let n=end;n!==start;){
      const link=parent.get(n);path.push({a:link.prev,b:n,rail:link.rail});n=link.prev;
    }
    path.reverse();routes.set(key,path);return path;
  }
  return {rotors,reachable,pathBetween};
}

export function networkPhases(from,to,config){
  const n=config.railNetwork, start=config.railLocations[from],end=config.railLocations[to];
  if(!start||!end)throw new Error('缺少停靠位 '+(!start?from:to));
  const path=n.pathBetween(start,end);
  if(!path.length)return [];
  const phases=[];
  let first=0;
  for(let i=0;i<path.length;i++){
    const here=path[i].b, rotor=n.rotors.get(here.key);
    if(i<path.length-1&&!rotor)continue;
    const edges=path.slice(first,i+1),points=[edges[0].a.p,...edges.map(e=>e.b.p)];
    const resources=new Set(edges.map(e=>'rail:'+e.rail));
    for(const e of edges)for(const node of [e.a,e.b]) {
      if(node.owners.size>1||n.rotors.has(node.key))resources.add('joint:'+node.key);
      if(n.rotors.has(node.key))resources.add('turntable:'+n.rotors.get(node.key));
    }
    if(first===0)resources.add('dock:'+from);
    if(i===path.length-1)resources.add('dock:'+to);
    const length=edges.reduce((sum,e)=>sum+dist(e.a.p,e.b.p),0);
    phases.push({category:'travel',label:from+' → '+to+' 軌道移動',path:points,from:points[0],to:points.at(-1),
      ticks:secondsToTicks(length/config.travelSpeedMps,config),resources:[...resources],departingDock:first===0,
      frontFrom:first===0&&config.stations[from]?from:null,frontTo:i===path.length-1&&config.stations[to]?to:null});
    if(rotor&&i<path.length-1){
      const heading=e=>yawOf([e.b.p[0]-e.a.p[0],e.b.p[1]-e.a.p[1]]);
      const yawStart=heading(path[i]),delta=heading(path[i+1])-yawStart;
      phases.push({category:'turntable',label:rotor+' 轉盤定位',from:here.p,to:here.p,yawStart,
        yawTravel:Math.atan2(Math.sin(delta),Math.cos(delta)),resources:['turntable:'+rotor,'joint:'+here.key],
        ticks:secondsToTicks(config.turntable.rotateS+config.turntable.confirmS+config.turntable.clearS,config)});
    }
    first=i+1;
  }
  return phases;
}
