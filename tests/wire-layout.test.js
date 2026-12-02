import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {Raycaster,Vector3} from 'three';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {DEMO} from '../src/config.js';
import {armPose} from '../src/robot-motion.js';
import {fixturePosition,gripOffset,poseFrontRobot} from '../src/cnc-front-transfer.js';
import {monitorInteriorPose,monitorAreaPose} from '../src/monitor.js';
import {stateAt} from '../src/playback.js';
import {buildSimulation,validateSimulation} from '../src/sim.js';
import {makeTrackLayout,validateTrackLayout} from '../src/track-layout.js';
import {makeWireSpur} from '../src/wire-editor.js';
import {configForWire,dockPlacement,inspectWirePlacement,nextWireId,placeWireInstance,restoreWireLayout,sockets,wireBounds} from '../src/wire-layout.js';

const [a,b]=sockets.map(dockPlacement), primary='WIRE-01';
const initial=restoreWireLayout();

test('only compatible faces snap, boundaries, loading corridors and rail approaches remain clear',()=>{
  const nearB={x:b.x+.30,z:b.z-.26,turn:3};
  assert.deepEqual(inspectWirePlacement(nearB).pose,b);
  assert.match(inspectWirePlacement({...nearB,turn:0}).message,/270°/);
  const side=inspectWirePlacement({x:20.3,z:-1.08,turn:0});
  assert.deepEqual(side.contact,{instance:'EDM-01',face:'left',otherFace:'right'});
  assert.equal(wireBounds(side.pose).left,wireBounds(DEMO.stations['EDM-01']).right);
  assert.equal(inspectWirePlacement({...side.pose,x:20.3,turn:1}).kind,'free');
  assert.match(inspectWirePlacement({x:-17,z:-19,turn:0}).message,/CNC-L01/);
  assert.match(inspectWirePlacement({x:16,z:-10,turn:0}).message,/軌道/);
  assert.match(inspectWirePlacement({x:16,z:3.2,turn:0}).message,/上下料/);
  assert.match(inspectWirePlacement({x:32,z:20,turn:0}).message,/地板/);
  assert.equal(inspectWirePlacement({x:30,z:-18,turn:1}).kind,'free');
});

test('a new instance has its own pose, dock and work-order assignment across reloads',()=>{
  const second=nextWireId(initial);
  assert.throws(()=>placeWireInstance(initial,second,a),/停靠位 A 已由 WIRE-01/);
  const dual=placeWireInstance(initial,second,b);
  assert.equal(initial.instances.length,1);
  assert.deepEqual(initial.instances[0].pose,a);
  assert.deepEqual(dual.instances.map(row=>[row.id,row.socket]),[[primary,'A'],[second,'B']]);
  assert.deepEqual(restoreWireLayout(JSON.stringify(dual)),dual);
  const config=configForWire(dual);
  assert.deepEqual(config.recipe.route.find(step=>step.id==='WIRE').machines,[second]);
  assert.deepEqual(config.stations[primary].dock,sockets[0].dock);
  const sim=buildSimulation(config);
  assert.deepEqual(validateSimulation(sim),[]);
  assert.equal(sim.events.filter(e=>e.type==='process_completed' && e.machine===second).length,6);
  assert.equal(sim.events.filter(e=>e.type==='process_completed' && e.machine===primary).length,0);
  const spare=placeWireInstance(dual,second,{x:30,z:-18,turn:1});
  assert.equal(spare.activeId,primary);
  const withSpare=configForWire(spare);
  assert.equal(makeTrackLayout(withSpare).docks.some(d=>d.id===second),false);
  assert.equal(buildSimulation(withSpare).stats.piecesDone,6);
  const disconnected=placeWireInstance(initial,primary,{x:20.2,z:-1.05,turn:0});
  assert.equal(disconnected.activeId,null);
  assert.deepEqual(restoreWireLayout(JSON.stringify(disconnected)),disconnected);
  assert.deepEqual(restoreWireLayout(JSON.stringify({version:1,pose:b})),placeWireInstance(initial,primary,b));
  assert.deepEqual(restoreWireLayout('{"version":1,"instances":[]}'),initial);
  assert.deepEqual(restoreWireLayout('invalid json'),initial);
});

test('moving a module releases both side faces and invalidates stale socket geometry',()=>{
  const free=placeWireInstance(initial,primary,{x:23,z:-17,turn:1});
  const second=nextWireId(free);
  const joined=placeWireInstance(free,second,{x:23.15,z:-21.09,turn:1});
  assert.equal(joined.instances[0].contact.instance,second);
  assert.equal(joined.instances[1].contact.instance,primary);
  assert.deepEqual(joined.instances[1].pose,{x:23,z:-21.1,turn:1});
  const separated=placeWireInstance(joined,primary,a);
  assert.equal(separated.instances[1].contact,null);
  const stale=configForWire(initial);
  stale.stations[primary].x++;
  assert.throws(()=>buildSimulation(stale),/進料面/);
  const unconnected=configForWire(initial);
  unconnected.stations[primary].socket=null;
  assert.throws(()=>buildSimulation(unconnected),/進料面/);
});

test('rotated B schedules all six pieces and the Blender gripper reaches the new fixture on all twelve handoffs',async()=>{
  const config=configForWire(placeWireInstance(initial,primary,b)), machine=config.stations[primary];
  const layout=makeTrackLayout(config), sim=buildSimulation(config);
  assert.deepEqual(validateTrackLayout(layout,config),[]);
  assert.deepEqual(validateSimulation(sim),[]);
  const spur=layout.docks.find(d=>d.id===primary);
  assert.deepEqual(spur.path,[sockets[1].entry,sockets[1].dock]);
  assert.notEqual(sim.durationTicks,buildSimulation(configForWire(initial)).durationTicks);
  assert.equal(sim.stats.processCompletions,42);
  assert.deepEqual(stateAt(sim,sim.durationTicks).stock,{RAW:0,WIP:0,FG:6});
  const arrivals=sim.spans.filter(s=>s.frontTo===primary);
  assert.equal(arrivals.length,12);
  for(const span of arrivals) {
    assert.deepEqual(span.path.slice(-2),spur.path);
    assert.ok(span.resources.includes('dock:'+primary));
  }
  const bytes=await readFile(new URL('../public/models/robot.glb',import.meta.url));
  const {scene:group}=await new GLTFLoader().parseAsync(bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength),'');
  const meshes=group.getObjectsByProperty('isMesh',true);
  const robot={group,shoulder:group.getObjectByName('Shoulder'),elbow:group.getObjectByName('Elbow'),
    wrist:group.getObjectByName('Wrist'),jaws:meshes.filter(m=>/^(rough|protect)-jaw/.test(m.name))};
  const fixture=new Vector3(...fixturePosition(machine));
  assert.ok(fixture.distanceTo(new Vector3(25.33,1.35,-5))<.001);
  const hands=sim.spans.filter(s=>s.station===primary && ['夾爪張開','夾爪夾緊'].includes(s.action));
  assert.equal(hands.length,12);
  for(const span of hands) {
    const state=stateAt(sim,(span.start+span.end)/2),arm=state.arms[span.arm];
    assert.equal(state.machines[primary].doorFraction,1);
    assert.deepEqual(arm.position,machine.dock);
    assert.equal(state.pieces[span.piece].location,primary);
    group.position.set(arm.position[0],0,arm.position[1]);
    poseFrontRobot(robot,arm.railYaw,armPose(arm,false));group.updateMatrixWorld(true);
    const tcp=robot.wrist.localToWorld(new Vector3(gripOffset.forward,gripOffset.height,0));
    assert.ok(tcp.distanceTo(fixture)<.001,span.taskId+' misses the rotated fixture');
  }
  const rails=makeWireSpur(sockets[1],layout);
  rails.updateMatrixWorld(true);
  const shoes=meshes.filter(m=>m.name.startsWith('rail-shoe'));
  assert.ok(shoes.length>=4);
  for(const shoe of shoes) {
    const origin=shoe.getWorldPosition(new Vector3());origin.y=1;
    const hits=new Raycaster(origin,new Vector3(0,-1,0)).intersectObject(rails);
    assert.ok(hits.some(hit=>Math.abs(hit.point.y-(config.railHeightM+.065))<.001),shoe.name);
  }
  for(const camera of [monitorInteriorPose(primary,1,config),monitorAreaPose('WIRE',1,config)])
    assert.ok(camera.position[0]<camera.target[0] && camera.target[0]>24);
});
