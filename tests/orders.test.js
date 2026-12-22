import assert from 'node:assert/strict';
import test from 'node:test';
import {ORDERS,ROUTING} from '../src/config.js';
import {catalog,commitModule,factoryConfig,nextModule,placementTargets,restoreFactoryLayout} from '../src/factory-layout.js';
import {buildSimulation,validateSimulation} from '../src/sim.js';

const base=restoreFactoryLayout();
const isMachine=r=>catalog[r.type].group==='machine';
const keep=types=>({...base,modules:base.modules.filter(r=>!isMachine(r)||types.includes(r.type)),preferred:{}});
function run(layout,order){
  const config=factoryConfig(layout,order);
  assert.deepEqual(config.layoutIssues,[]);
  const result=buildSimulation(config,{dueMinutes:order.dueMinutes});
  assert.deepEqual(validateSimulation(result),[]);
  return result;
}
const minutes=result=>Number(result.stats.completedAtMinutes.toFixed(1));

test('SO-001 keeps the shipped timetable and the 248.4-minute rebuild from the plan',()=>{
  // 出廠時刻表只給沒有記路由版本的舊批次重播；新方案用通用路網
  assert.equal(minutes(buildSimulation(factoryConfig(base,ORDERS['SO-001'],{routing:ROUTING.shipped}))),257.4);
  assert.equal(minutes(run(base,ORDERS['SO-001'])),246);
  let layout=keep([]);
  for(const type of ['rough','grind','wire','feature','edm','finish','cmm','rough']){
    const row=nextModule(layout,type);
    layout=commitModule(layout,row,placementTargets(layout,row,0).find(t=>!t.occupied).pose);
  }
  const result=run(layout,ORDERS['SO-001']);
  assert.equal(minutes(result),248.4);
  assert.equal(Number(result.stats.lateByMinutes.toFixed(1)),8.4);
});

test('SO-002 runs on rough, grind and CMM only, and names the step a missing machine leaves undone',()=>{
  const order=ORDERS['SO-002'];
  const result=run(keep(['rough','grind','cmm']),order);
  assert.equal(result.stats.processCompletions,18);
  assert.equal(result.stats.piecesDone,6);
  const grippers=new Map(result.tasks.map(t=>[t.dest,t.neededTool]));
  assert.equal(grippers.get('GRIND-01'),'ROUGH');
  assert.equal(grippers.get('CMM-01'),'PROTECT');
  assert.deepEqual(factoryConfig(keep(['rough','cmm']),order).layoutIssues,['平面研磨：沒有接軌的平面研磨機']);
});

test('SO-003 leaves the feature CNC on the floor unused and still runs 24 operations',()=>{
  const result=run(base,ORDERS['SO-003']);
  assert.equal(result.stats.processCompletions,24);
  assert.equal(result.pieces.length,4);
  assert.ok(!result.spans.some(s=>s.category==='process'&&s.station==='CNC-R02'));
  assert.ok(minutes(result)<=ORDERS['SO-003'].dueMinutes);
  assert.ok(minutes(run(base,ORDERS['SO-002']))<=ORDERS['SO-002'].dueMinutes);
});

test('a saved floor without machines restores as saved; a save that lost a fixed store dock does not',()=>{
  const empty=keep([]);
  assert.equal(restoreFactoryLayout(JSON.stringify(empty)).modules.length,empty.modules.length);
  const noRaw={...empty,modules:empty.modules.filter(r=>r.id!=='DOCK-RAW')};
  assert.equal(restoreFactoryLayout(JSON.stringify(noRaw)).modules.length,base.modules.length);
});
