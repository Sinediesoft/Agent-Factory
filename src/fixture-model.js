// 交接台與換爪架（P2-3）的簡單方塊模型。本地 +Z 是正面進料面，交接台背面也是進料面。
import * as THREE from 'three';
import {fixtureFaceM} from './factory-layout.js';

const material=color=>new THREE.MeshStandardMaterial({color,metalness:.25,roughness:.6});
const steel=material(0x7a8a94),face=material(0xedbe60),post=material(0x969fa8);
function part(group,material,w,h,d,x,y,z){
  const mesh=new THREE.Mesh(new THREE.BoxGeometry(w,h,d),material);
  mesh.position.set(x,y,z);mesh.castShadow=true;mesh.receiveShadow=true;group.add(mesh);
}
// 台面高度：工件放在交接台上時的高度
export const handoffTopY=.92;
export function fixtureModel(type){
  const group=new THREE.Group();
  if(type==='handoff'){
    part(group,steel,1.4,.9,.9,0,.45,0);
    for(const z of [-.42,.42])part(group,face,1.42,.06,.08,0,handoffTopY-.03,z);
  }else{
    part(group,steel,1.4,.3,.9,0,.15,0);
    for(const [x,color] of [[-.4,0xe9d9a6],[.4,0xa8e5c7]]){
      part(group,post,.14,1.2,.14,x,.9,0);
      part(group,material(color),.4,.36,.5,x,1.6,.12);
    }
  }
  // 地面標出進料面朝向的停靠位
  const marker=new THREE.Mesh(new THREE.RingGeometry(.3,.4,24),new THREE.MeshBasicMaterial({color:0xedbe60}));
  marker.rotation.x=-Math.PI/2;marker.position.set(0,.02,fixtureFaceM);group.add(marker);
  if(type==='handoff'){const back=marker.clone();back.position.z=-fixtureFaceM;group.add(back);}
  return group;
}
