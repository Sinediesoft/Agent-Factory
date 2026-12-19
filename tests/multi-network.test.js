// P2-3：多臂、獨立軌道與交接台。布局見 rail-cells.js。
import assert from 'node:assert/strict';
import test from 'node:test';
import {ORDERS} from '../src/config.js';
import {factoryConfig} from '../src/factory-layout.js';
import {runLayout} from '../src/plan-state.js';
import {stateAt} from '../src/playback.js';
import {buildSimulation,validateSimulation} from '../src/sim.js';
import {chainCell,southCell,southResources} from './rail-cells.js';

test('three arms on two rail networks run SO-001 with handoffs and nobody holds a piece twice',()=>{
  const layout=southCell(),config=factoryConfig(layout,ORDERS['SO-001']);
  assert.deepEqual(config.layoutIssues,[]);
  assert.deepEqual(config.networks.map(n=>[n.id,n.arms]),[['NET-1',['R1','R2']],['NET-2',['R3']]]);
  assert.deepEqual(config.networks[1].toolDocks,['RACK-01']);
  assert.deepEqual(config.handoffs,[{id:'XFER-01',capacity:1,faces:[
    {network:'NET-1',dock:'A',location:'XFER-01@A'},{network:'NET-2',dock:'SPUR-01',location:'XFER-01@SPUR-01'}]}]);
  const run=buildSimulation(config);
  assert.deepEqual(validateSimulation(run),[]);
  assert.equal(run.stats.piecesDone,6);
  // 每件工件進出線割機各經過交接台一次：主網放上、NET-2 取走，回程反過來
  const onHandoff=run.events.filter(e=>e.type==='placed'&&e.dest.startsWith('XFER-01@'));
  assert.equal(onHandoff.length,12);
  for(const e of run.events.filter(e=>e.type==='picked'||e.type==='placed')){
    const face=e.source??e.dest;
    if(face.startsWith('XFER-01@'))assert.equal(config.armNetwork[e.arm],config.locationNetwork[face],e.arm+' '+face);
  }
  assert.ok(run.tasks.filter(t=>t.dest==='WIRE-01').every(t=>t.arm==='R3'));
  assert.ok(run.tasks.filter(t=>t.arm==='R3').every(t=>t.source.startsWith('XFER-01@')||t.source==='WIRE-01'));
  // 回放：工件在交接台上時不在任何手臂手上，看板持有者是交接台
  const handover=onHandoff[0],state=stateAt(run,handover.tick);
  assert.equal(state.pieces[handover.piece].location,'XFER-01');
  assert.equal(state.pieces[handover.piece].carriedBy,null);
  assert.equal(state.handoffs['XFER-01'],handover.piece);
});

test('the prototype applies with its extra stock, and the default stock names what it is short of',()=>{
  const layout=southCell();
  assert.deepEqual(runLayout(layout,'SO-001',southResources()).problems,[]);
  const {problems,run}=runLayout(layout,'SO-001',{...southResources(),stock:{...southResources().stock,handoff:0}});
  assert.deepEqual(problems,['交接台 配置 1 座，庫存 0 座']);
  assert.equal(run.stats,null);
});

test('without the handoff, without the rack or without the third arm the wire cell is reported and nothing runs',()=>{
  const without=id=>{const l=southCell();return {...l,modules:l.modules.filter(r=>r.id!==id)};};
  assert.deepEqual(factoryConfig(without('XFER-01')).layoutIssues,
    ['WIRE-01（停靠位 SPUR-03）所在軌道沒有連到料倉','線割：沒有接軌的線切割機']);
  assert.deepEqual(factoryConfig(without('RACK-01')).layoutIssues,['線割 需要保護爪，NET-2 沒有換爪架']);
  assert.deepEqual(factoryConfig(without('R3')).layoutIssues,['NET-2 沒有手臂，線割無法上下料']);
  const {problems,run}=runLayout(without('XFER-01'),'SO-001',southResources());
  assert.ok(problems.includes('線割：沒有接軌的線切割機'));
  assert.equal(run.stats,null);
});

test('two capacity-1 handoffs in a chain deadlock: the run stops and names each stuck piece and what it waits for',()=>{
  const config=factoryConfig(chainCell(),ORDERS['SO-001']);
  assert.deepEqual(config.layoutIssues,[]);
  assert.deepEqual(config.handoffRoute['NET-1'],{'NET-2':'XFER-01','NET-3':'XFER-01'});
  const run=buildSimulation(config);
  // P01 從主網送往放電機，停在 XFER-01 等 XFER-02；P02 從線割機回主網，停在 XFER-02 等 XFER-01
  assert.deepEqual(run.deadlock.pieces.slice(0,2),[
    {piece:'P01',at:'XFER-01',waitingFor:'XFER-02（交接台，P02 占用）'},
    {piece:'P02',at:'XFER-02',waitingFor:'XFER-01（交接台，P01 占用）'}]);
  const [report,...rest]=validateSimulation(run);
  assert.match(report,/^死鎖：P01 在 XFER-01 等 XFER-02（交接台，P02 占用）；P02 在 XFER-02 等 XFER-01/);
  assert.deepEqual(rest,[]);
});

// 竄改一份合格回放的事件，驗證要抓得到
function tampered(edit){
  const run=buildSimulation(factoryConfig(southCell()));
  return validateSimulation({...run,events:edit(run.events.map(e=>({...e})))});
}
test('validation catches a piece taken from a holder that does not have it, and a handoff holding two pieces',()=>{
  const twice=tampered(events=>{
    const first=events.find(e=>e.type==='picked'&&e.source==='RAW');
    return [...events,{...first,arm:'R2',taskId:'FAKE',tick:first.tick+1}].sort((a,b)=>a.tick-b.tick);
  });
  assert.ok(twice.some(e=>/^P01 在 R\d，R2 卻從 RAW 取走$/.test(e)),twice.join('\n'));
  const crowded=tampered(events=>{
    // 另一件工件放上交接台的時間，提前到第一件剛放上、還沒被取走的時候
    const onHandoff=events.filter(e=>e.type==='placed'&&e.dest.startsWith('XFER-01@'));
    const first=onHandoff[0],second=onHandoff.find(e=>e.piece!==first.piece);
    return events.map(e=>e===second?{...e,tick:first.tick+1}:e).sort((a,b)=>a.tick-b.tick);
  });
  assert.ok(crowded.includes('XFER-01 超過容量 1'),crowded.join('\n'));
});

test('one simulation of the prototype stays well under the 200 ms budget',()=>{
  const config=factoryConfig(southCell());
  buildSimulation(config);
  const start=performance.now();
  for(let i=0;i<5;i++)buildSimulation(config);
  const each=(performance.now()-start)/5;
  assert.ok(each<200,each.toFixed(1)+' ms');
});
