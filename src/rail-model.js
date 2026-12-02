import * as THREE from 'three';
import {dist,railGauge,railHeight,railShapes} from './rail-modules.js';

export const railColors={straight:'#82dfd4',curve:'#82dfd4',junction:'#ffd064',ring:'#c5b8e9',dock:'#87bcae'};
const cube=new THREE.BoxGeometry(1,1,1);
const steel=new THREE.MeshStandardMaterial({color:0x9bb2bf,emissive:0x718b9c,emissiveIntensity:.19,metalness:.65,roughness:.37});
const base=new THREE.MeshStandardMaterial({color:0x627277,roughness:.8});
const collar=new THREE.CylinderGeometry(1.1,1.1,.16,32);
const stripes=Object.fromEntries(Object.entries(railColors).map(([type,color])=>[type,new THREE.MeshBasicMaterial({color})]));
const transform=new THREE.Object3D();

function matrix(x,y,z,yaw,width,height,depth){
  transform.position.set(x,y,z);transform.rotation.y=yaw;transform.scale.set(width,height,depth);
  transform.updateMatrix();return transform.matrix.clone();
}
function bars(group,items,material){
  if(!items.length)return;
  const mesh=new THREE.InstancedMesh(cube,material,items.length);
  items.forEach((m,i)=>mesh.setMatrixAt(i,m));mesh.castShadow=true;mesh.receiveShadow=true;
  mesh.computeBoundingSphere();group.add(mesh);
}
export function railModel(source,trackTemplate,dimensions={}){
  const shape=typeof source==='string'?railShapes[source]:source;
  const {gaugeM=railGauge,railHeightM=railHeight,sleeperSpacingM=.9}=dimensions;
  const group=new THREE.Group(),rails=[],ties=[],lines=[];
  for(const source of shape.paths){
    const path=shape.stop?[...source,shape.stop.end]:source;
    let nextTie=0;
    for(let i=1;i<path.length;i++){
      const a=path[i-1],b=path[i],length=dist(a,b);
      if(length<.00001)continue;
      const dx=(b[0]-a[0])/length,dz=(b[1]-a[1])/length,yaw=Math.atan2(dx,dz);
      const x=(a[0]+b[0])/2,z=(a[1]+b[1])/2;
      for(const s of [-gaugeM/2,gaugeM/2])rails.push(matrix(x+s*dz,railHeightM,z-s*dx,yaw,.075,.13,length+.014));
      lines.push(matrix(x,railHeightM-.025,z,yaw,.06,.014,length));
      while(nextTie<length){ties.push(matrix(a[0]+dx*nextTie,.085,a[1]+dz*nextTie,yaw,1.02,.15,.16));nextTie+=sleeperSpacingM;}
      nextTie-=length;
    }
  }
  bars(group,rails,steel);bars(group,ties,base);bars(group,lines,stripes[shape.type]);
  if(shape.rotor){
    const table=trackTemplate?.getObjectByName('Turntable_CNC')?.clone(true)??new THREE.Mesh(collar,base);
    table.position.set(shape.rotor[0],0,shape.rotor[1]);
    const rotor=table.getObjectByName('Rotor_CNC');if(rotor)rotor.name='module-rotor';
    group.add(table);
  }
  if(shape.stop&&trackTemplate){
    const marker=trackTemplate.getObjectByName('Dock_WIRE-01')?.clone(true);
    if(marker){marker.position.set(shape.stop.p[0],0,shape.stop.p[1]);marker.rotation.y=Math.atan2(-shape.stop.dir[0],-shape.stop.dir[1]);group.add(marker);}
  }
  return group;
}
export function mapGuides(rails){
  return Object.keys(railColors).map(type=>[railColors[type],rails.filter(r=>r.type===type).flatMap(r=>r.paths.map(p=>r.stop?[...p,r.stop.end]:p))]);
}
