// P2-3 測試用的多軌道布局。southCell：在 A 位下方另接一組軌道（兩個環軌、一段直軌、四段停靠支軌），
// 放線割機、第三支手臂與換爪架，交接台跨在 A 位與新軌道之間，整個在 65 × 50 m 內。
// chainCell：再往南接第三組軌道，線割機與放電機搬過去，需要 65 × 110 m 的場地。
import assert from 'node:assert/strict';
import {commitModule,defaultResources,inspectModule,nextModule,restoreFactoryLayout} from '../src/factory-layout.js';

const pose=(x,z,turn)=>({x,z,turn});
function place(layout,type,p,floor){
  const row=nextModule(layout,type),result=inspectModule(layout,row,p,floor);
  assert.ok(result.valid,row.id+' '+result.message);
  assert.deepEqual(result.pose,p,row.id+' 要落在指定位置');
  return commitModule(layout,row,p,floor);
}
export function southCell(){
  const base=restoreFactoryLayout();
  let layout={...base,modules:base.modules.filter(r=>r.id!=='WIRE-01')};
  for(const [type,p] of [
    ['dock',pose(16,-19.5,2)],      // SPUR-01：交接台背面，停靠位在 (16,-15.5)
    ['ring',pose(16,-21.5,0)],      // LOOP-01
    ['dock',pose(14,-21.5,1)],      // SPUR-02：換爪架
    ['straight',pose(18,-21.5,3)],  // LINE-01
    ['ring',pose(24,-21.5,0)],      // LOOP-02
    ['dock',pose(24,-19.5,2)],      // SPUR-03：線割機
    ['dock',pose(26,-21.5,3)],      // SPUR-04：第三支手臂
    ['wire',pose(23.7,-11.5,2)],    // WIRE-01 接 SPUR-03
    ['robot',pose(30,-21.5,0)],     // R3 接 SPUR-04
    ['toolrack',pose(8,-21.5,1)],   // RACK-01 接 SPUR-02
    ['handoff',pose(16,-13.5,0)],   // XFER-01：正面 A 位，背面 SPUR-01
  ])layout=place(layout,type,p);
  return layout;
}
// 原型多用的庫存：直軌 1、環軌 2、停靠支軌 4、手臂 1、交接台 1、換爪架 1
export function southResources(){
  const r=defaultResources(),more={straight:1,ring:2,dock:4,robot:1,handoff:1,toolrack:1};
  for(const [type,n] of Object.entries(more))r.stock[type]+=n;
  return r;
}

export const chainFloor={width:65,depth:110};
export function chainCell(){
  let layout=southCell();
  layout={...layout,modules:layout.modules.filter(r=>r.id!=='WIRE-01'&&r.id!=='EDM-01')};
  for(const [type,p] of [
    ['dock',pose(16,-23.5,0)],      // SPUR-05：XFER-02 正面
    ['handoff',pose(16,-29.5,0)],   // XFER-02
    ['dock',pose(16,-35.5,2)],      // SPUR-06：XFER-02 背面，第三組軌道
    ['ring',pose(16,-37.5,0)],['dock',pose(14,-37.5,1)],['toolrack',pose(8,-37.5,1)],
    ['dock',pose(18,-37.5,3)],['wire',pose(26,-37.2,3)],
    ['straight',pose(16,-39.5,0)],['ring',pose(16,-45.5,0)],['dock',pose(18,-45.5,3)],['edm',pose(26,-45.5,3)],
    ['dock',pose(16,-47.5,0)],['robot',pose(16,-51.5,3)],
  ])layout=place(layout,type,p,chainFloor);
  return layout;
}
