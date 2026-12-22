import assert from 'node:assert/strict';
import {access,readFile} from 'node:fs/promises';
import test from 'node:test';
import {Vector3} from 'three';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {DEMO,ROUTING} from '../src/config.js';
import {fixturePosition,gripOffset,poseFrontRobot,railSample} from '../src/cnc-front-transfer.js';
import {catalog,commitModule,factoryConfig,inspectModule,nextModule,placementTargets,restoreFactoryLayout} from '../src/factory-layout.js';
import {placedRail} from '../src/rail-modules.js';
import {stateAt} from '../src/playback.js';
import {armPose,robotTrial} from '../src/robot-motion.js';
import {buildSimulation,validateSimulation} from '../src/sim.js';
import {dockPlacement,placeWireInstance,restoreWireLayout,sockets} from '../src/wire-layout.js';

const pose=(x,z,turn)=>({x,z,turn});
const find=(layout,id)=>layout.modules.find(r=>r.id===id);
const bay=(layout,row,code,turn=0)=>placementTargets(layout,row,turn).find(t=>t.id===code).pose;
const move=(layout,id,p)=>commitModule(layout,find(layout,id),p);
function completed(config){
  assert.deepEqual(config.layoutIssues,[]);
  const run=buildSimulation(config);
  assert.deepEqual(validateSimulation(run),[]);
  assert.deepEqual(stateAt(run,run.durationTicks).stock,{RAW:0,WIP:0,FG:6});
  assert.equal(run.stats.processCompletions,42);
  return run;
}

test('every installed machine, arm and rail has an editable placement and the original timetable survives',async()=>{
  const layout=restoreFactoryLayout(), config=factoryConfig(layout);
  assert.equal(layout.modules.length,46);
  assert.equal(config.layoutRails.length,36);
  assert.equal(new Set(Object.values(catalog).map(s=>s.key)).size,15);
  for(const row of layout.modules){
    const result=inspectModule(layout,row,row.pose);
    assert.ok(result.valid,row.id+' '+result.message);
    assert.deepEqual(result.pose,row.pose);
  }
  for(const [type,s] of Object.entries(catalog)){
    const path=type==='wire'?'wire-01-icon.webp':'module-icons/'+(s.model??type)+'.webp';
    await access(new URL('../public/'+path,import.meta.url));
  }
  for(const [id,station] of Object.entries(DEMO.stations))assert.equal(config.stations[id].label,station.label);
  const original=buildSimulation(DEMO), current=completed(factoryConfig(layout,undefined,{routing:ROUTING.shipped}));
  assert.deepEqual(current.tasks,original.tasks);
  assert.equal(current.durationTicks,original.durationTicks);
});

test('upgrade both WIRE save formats and round-trip confirmed modules and machine selection',()=>{
  const original=restoreWireLayout(),b=dockPlacement(sockets[1]);
  const first=restoreFactoryLayout(null,JSON.stringify({version:1,pose:b}));
  assert.deepEqual(find(first,'WIRE-01').pose,b);
  const v1=placeWireInstance(original,'WIRE-02',b);
  const migrated=restoreFactoryLayout(null,JSON.stringify(v1));
  assert.equal(factoryConfig(migrated).activeWire,'WIRE-02');
  const newCnc=nextModule(migrated,'feature');
  const next=commitModule(migrated,newCnc,pose(27,15,0));
  assert.deepEqual(restoreFactoryLayout(JSON.stringify(next)),next);
  assert.deepEqual(restoreFactoryLayout('broken',JSON.stringify(v1)),migrated);
  assert.equal(find(migrated,newCnc.id),undefined);
});

test('new machines keep their process roles and the Blender gripper reaches the rotated front fixture',async()=>{
  const bytes=await readFile(new URL('../public/models/robot.glb',import.meta.url));
  const {scene:group}=await new GLTFLoader().parseAsync(bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength),'');
  const robot={group,shoulder:group.getObjectByName('Shoulder'),elbow:group.getObjectByName('Elbow'),wrist:group.getObjectByName('Wrist'),
    jaws:group.getObjectsByProperty('isMesh',true).filter(n=>/^(rough|protect)-jaw/.test(n.name))};
  for(const [type,spec] of Object.entries(catalog).filter(([,s])=>s.group==='machine')){
    const base=restoreFactoryLayout(),row=nextModule(base,type),target=bay(base,row,'B');
    assert.equal(inspectModule(base,row,{...target,turn:0}).valid,false);
    const config=factoryConfig(commitModule(base,row,{...target,x:target.x+.16})),run=completed(config);
    const machine=config.stations[row.id];
    assert.deepEqual(machine.dock,sockets[1].dock);
    assert.equal(machine.yaw,3*Math.PI/2);
    const steps=run.events.filter(e=>e.machine===row.id&&e.type==='process_completed');
    assert.ok(steps.length>0&&steps.every(e=>e.step===spec.stage),type);
    const hands=run.spans.filter(s=>s.station===row.id&&['夾爪張開','夾爪夾緊'].includes(s.action));
    assert.equal(hands.length,steps.length*2);
    for(const span of hands){
      const state=stateAt(run,(span.start+span.end)/2),arm=state.arms[span.arm];
      group.position.set(arm.position[0],0,arm.position[1]);
      poseFrontRobot(robot,arm.railYaw,armPose(arm,false));group.updateMatrixWorld(true);
      const tcp=robot.wrist.localToWorld(new Vector3(gripOffset.forward,gripOffset.height,0));
      assert.ok(tcp.distanceTo(new Vector3(...fixturePosition(machine)))<.001,row.id+' '+span.taskId);
    }
  }
});

test('a snapped straight, bend, turntable and dock carry the arm to the new CNC station',()=>{
  let layout=restoreFactoryLayout();
  for(const [type,p] of [['straight',pose(14.1,8.9,2)],['curve',pose(16,15,1)],['junction',pose(19,15,3)],['dock',pose(22,15,3)]]){
    const row=nextModule(layout,type);
    assert.equal(inspectModule(layout,row,p).kind,'joint');
    layout=commitModule(layout,row,p);
  }
  assert.deepEqual(find(layout,'LINE-01').pose,pose(14,9,2));
  const cnc=nextModule(layout,'feature');
  layout=commitModule(layout,cnc,bay(layout,cnc,'SPUR-01'));
  const config=factoryConfig(layout),run=completed(config);
  assert.equal(config.stations[cnc.id].socket,'SPUR-01');
  const task=run.tasks.find(t=>t.dest===cnc.id);
  const phases=run.spans.filter(s=>s.taskId===task.id&&s.category==='travel');
  for(const id of ['LINE-01','ARC-01','JCT-01','SPUR-01'])assert.ok(phases.some(p=>p.resources.includes('rail:'+id)),id);
  const curve=placedRail(find(layout,'ARC-01')).paths[0];
  assert.ok(phases.some(p=>curve.every(v=>p.path.some(w=>Math.hypot(v[0]-w[0],v[1]-w[1])<.001))));
  assert.ok(run.spans.some(s=>s.category==='turntable'&&s.resources.includes('turntable:JCT-01')));
  for(const p of phases){
    const tick=(p.start+p.end)/2,arm=stateAt(run,tick).arms[task.arm];
    assert.deepEqual(arm.position,railSample(p.path,.5).point);
  }
  const offline=move(layout,'LINE-01',pose(-27,8,0));
  const alternate=factoryConfig(offline);
  assert.equal(alternate.stations[cnc.id].socket,null);
  assert.ok(!completed(alternate).tasks.some(t=>t.dest===cnc.id));
  assert.equal(factoryConfig(move(offline,'LINE-01',pose(14,9,2))).stations[cnc.id].socket,'SPUR-01');
});

test('shared parking, grippers and previews follow all deployed arms and recover after a spur moves',()=>{
  let layout=restoreFactoryLayout();
  const r3=nextModule(layout,'robot');
  assert.equal(inspectModule(layout,r3,pose(30,20,0)).valid,false);
  assert.match(inspectModule(layout,r3,bay(layout,r3,'I1')).message,/已由 R1 使用/);
  layout=commitModule(layout,r3,bay(layout,r3,'B',2));
  const config=factoryConfig(layout),run=completed(config);
  assert.equal(config.armPlacements.R3.socket,'B');
  assert.equal(config.armPlacements.R3.yaw,Math.PI);
  for(const id of ['R1','R2','R3']){
    assert.ok(run.tasks.some(t=>t.arm===id));
    assert.equal(robotTrial(run,id).armId,id);
  }
  for(const s of run.spans.filter(s=>s.category==='tool')){
    const tick=(s.start+s.end)/2,tools=Object.values(stateAt(run,tick).arms).map(a=>a.mountedTool).filter(Boolean);
    assert.equal(new Set(tools).size,tools.length);
  }
  const start=find(layout,'DOCK-I1').pose;
  const detached=move(layout,'DOCK-I1',pose(-27,8,0));
  const withParked=completed(factoryConfig(detached));
  assert.ok(!withParked.tasks.some(t=>t.arm==='R1'));
  assert.equal(stateAt(withParked,0).arms.R1.status,'offline');
  assert.deepEqual(stateAt(withParked,0).arms.R1.position,stateAt(run,0).arms.R1.position);
  const restored=move(detached,'DOCK-I1',start);
  assert.equal(factoryConfig(restored).armStart.R1,'I1');
  const oneToolDock=factoryConfig(move(restored,'DOCK-T1',pose(-27,8,0)));
  assert.deepEqual(oneToolDock.armToolDock,{R1:'T2',R2:'T2',R3:'T2'});
  completed(oneToolDock);
});

test('disconnected required equipment blocks the order and reconnecting restores the whole run',()=>{
  const layout=restoreFactoryLayout(),id='DOCK-GRIND-01',home=find(layout,id).pose;
  const away=move(layout,id,pose(-27,8,0));
  assert.deepEqual(factoryConfig(away).recipe.route.find(s=>s.id==='GRIND').machines,[]);
  assert.ok(factoryConfig(away).layoutIssues.some(s=>s.includes('研磨')));
  let noArms=move(layout,'DOCK-I1',pose(-27,8,0));
  noArms=move(noArms,'DOCK-I2',pose(27,16,0));
  assert.deepEqual(factoryConfig(noArms).armStart,{});
  assert.ok(factoryConfig(noArms).layoutIssues.some(s=>s.includes('手臂')));
  const originalRaw=find(layout,'DOCK-RAW').pose;
  const withoutRaw=move(layout,'DOCK-RAW',pose(-27,8,0)),replacement=nextModule(withoutRaw,'dock');
  const reconnected=commitModule(withoutRaw,replacement,{...originalRaw,turn:2});
  const newConfig=factoryConfig(reconnected);
  assert.equal(newConfig.layoutRails.find(r=>r.id===replacement.id).stop.code,'RAW');
  assert.ok(!placementTargets(reconnected,nextModule(reconnected,'robot'),0).some(t=>t.id==='RAW'));
  completed(newConfig);
  const restored=move(away,id,home);
  assert.equal(completed(factoryConfig(restored)).durationTicks,completed(factoryConfig(layout)).durationTicks);
});

test('track ends require open joints, parallel rails clear each other, and rails snap back to parked machines',()=>{
  const initial=restoreFactoryLayout(),line=nextModule(initial,'straight');
  const layout=commitModule(initial,line,pose(27,12,0)),second=nextModule(layout,'straight');
  for(const p of [pose(27.26,12,0),pose(29,10,1),pose(32.3,12,0)])assert.equal(inspectModule(layout,second,p).valid,false);
  const ring=nextModule(layout,'ring'),ringPoint=pose(-27,8,1);
  const withRing=commitModule(layout,ring,ringPoint);
  const geometry=placedRail(find(withRing,ring.id));
  assert.equal(geometry.ports.length,4);
  const nonPort=geometry.paths[0][6];
  assert.equal(inspectModule(withRing,second,pose(nonPort[0],nonPort[1],3)).valid,false);
  const grinder=nextModule(initial,'grind'),ground=pose(27,12,0);
  const withGrinder=commitModule(initial,grinder,ground),dock=nextModule(withGrinder,'dock');
  const snap=placementTargets(withGrinder,dock,0).find(t=>t.label.includes(grinder.id));
  assert.ok(snap);
  const result=inspectModule(withGrinder,dock,{...snap.pose,x:snap.pose.x+.32});
  assert.equal(result.kind,'joint');assert.deepEqual(result.pose,snap.pose);
  assert.equal(factoryConfig(commitModule(withGrinder,dock,result.pose)).stations[grinder.id].socket,null);
});
